import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { APP_DEFINITIONS } from "./app-definitions.generated.js";
import { connectionMethodDefSchema } from "./validators/app-definition.js";
import {
  APP_STORE_DEFINITIONS,
  APP_STORE_HIDDEN_SLUGS,
  CONNECTABLE_APP_DEFINITIONS,
  DEFAULT_OWNERSHIP_AVAILABILITY,
  appSupportsCatalogSetup,
  connectionMethodUsesManagedConnector,
  getAvailableConnectionMethod,
  getAvailableConnectionMethods,
  getAppDefinitionForUrl,
  getConnectableAppDefinition,
  getAppStoreDefinition,
  getManagedConnectorFallbackMethod,
  getRecommendedConnectionMethod,
  isRetiredReconnectableConnectionMethod,
  recommendedDefaultsForApp,
  resolveConnectionMethodServerUrl,
} from "./app-definitions.js";
import {
  GOOGLE_WORKSPACE_CONNECTOR_PROFILE_IDS,
  GOOGLE_WORKSPACE_CONNECTOR_PROFILES,
  type GoogleWorkspaceConnectorProfileId,
} from "./google-workspace-connectors.js";
import {
  BLOCKED_MCP_PROVIDERS,
  SELF_SERVE_MCP_CANDIDATES,
  SELF_SERVE_MCP_RESEARCH,
} from "./self-serve-mcp-research.js";
import { aiConnectionRouterAppDefinition } from "./ai-connection-router.js";
import { aiConnectionCatalogSlug, aiProviderSetupPreset } from "./ai-provider-routing.js";
import { appDefinitionSchema, appDefinitionsSchema } from "./validators/app-definition.js";

const googleScope = (scope: string) =>
  `https://www.googleapis.com/auth/${scope}`;

const GOOGLE_WORKSPACE_PROFILE_EXPECTATIONS = [
  {
    profile: "gmail.read",
    appSlug: "gmail",
    serverUrl: "https://gmailmcp.googleapis.com/mcp/v1",
    capability: "read",
    riskTier: "S3",
    scopes: [googleScope("gmail.readonly")],
    writeTools: [],
  },
  {
    profile: "gmail.draft",
    appSlug: "gmail",
    serverUrl: "https://gmailmcp.googleapis.com/mcp/v1",
    capability: "draft",
    riskTier: "S4",
    scopes: [googleScope("gmail.readonly"), googleScope("gmail.compose")],
    writeTools: ["create_draft"],
  },
  {
    profile: "gmail.archive",
    appSlug: "gmail",
    serverUrl: "https://gmailmcp.googleapis.com/mcp/v1",
    capability: "archive",
    riskTier: "S4",
    scopes: [googleScope("gmail.readonly"), googleScope("gmail.modify")],
    writeTools: ["unlabel_thread"],
  },
  {
    profile: "drive.read",
    appSlug: "google-drive",
    serverUrl: "https://drivemcp.googleapis.com/mcp/v1",
    capability: "read",
    riskTier: "S3",
    scopes: [googleScope("drive.readonly")],
    writeTools: [],
  },
  {
    profile: "drive.write",
    appSlug: "google-drive",
    serverUrl: "https://drivemcp.googleapis.com/mcp/v1",
    capability: "write",
    riskTier: "S4",
    scopes: [googleScope("drive.readonly"), googleScope("drive.file")],
    writeTools: ["copy_file", "create_file"],
  },
  {
    profile: "docs.read",
    appSlug: "google-docs",
    serverUrl: "https://docsmcp.googleapis.com/mcp/v1",
    capability: "read",
    riskTier: "S3",
    scopes: [googleScope("documents.readonly")],
    writeTools: [],
  },
  {
    profile: "docs.write",
    appSlug: "google-docs",
    serverUrl: "https://docsmcp.googleapis.com/mcp/v1",
    capability: "write",
    riskTier: "S4",
    scopes: [googleScope("documents")],
    writeTools: ["update_doc"],
  },
  {
    profile: "sheets.read",
    appSlug: "google-sheets",
    serverUrl: "https://sheetsmcp.googleapis.com/mcp/v1",
    capability: "read",
    riskTier: "S3",
    scopes: [googleScope("spreadsheets.readonly")],
    writeTools: [],
  },
  {
    profile: "sheets.write",
    appSlug: "google-sheets",
    serverUrl: "https://sheetsmcp.googleapis.com/mcp/v1",
    capability: "write",
    riskTier: "S4",
    scopes: [googleScope("spreadsheets")],
    writeTools: [
      "update_spreadsheet",
      "update_values",
      "update_formulas",
      "insert_dimension",
    ],
  },
  {
    profile: "slides.read",
    appSlug: "google-slides",
    serverUrl: "https://slidesmcp.googleapis.com/mcp/v1",
    capability: "read",
    riskTier: "S3",
    scopes: [googleScope("presentations.readonly")],
    writeTools: [],
  },
  {
    profile: "slides.write",
    appSlug: "google-slides",
    serverUrl: "https://slidesmcp.googleapis.com/mcp/v1",
    capability: "write",
    riskTier: "S4",
    scopes: [googleScope("presentations")],
    writeTools: ["update_presentation"],
  },
  {
    profile: "calendar.read",
    appSlug: "google-calendar",
    serverUrl: "https://calendarmcp.googleapis.com/mcp/v1",
    capability: "read",
    riskTier: "S3",
    scopes: [
      googleScope("calendar.calendarlist.readonly"),
      googleScope("calendar.events.freebusy"),
      googleScope("calendar.events.readonly"),
    ],
    writeTools: [],
  },
  {
    profile: "calendar.write",
    appSlug: "google-calendar",
    serverUrl: "https://calendarmcp.googleapis.com/mcp/v1",
    capability: "write",
    riskTier: "S4",
    scopes: [
      googleScope("calendar.calendarlist.readonly"),
      googleScope("calendar.events"),
    ],
    writeTools: [
      "create_event",
      "update_event",
      "delete_event",
      "respond_to_event",
    ],
  },
  {
    profile: "chat.read",
    appSlug: "google-chat",
    serverUrl: "https://chatmcp.googleapis.com/mcp/v1",
    capability: "read",
    riskTier: "S3",
    scopes: [
      googleScope("chat.spaces.readonly"),
      googleScope("chat.messages.readonly"),
    ],
    writeTools: [],
  },
  {
    profile: "chat.write",
    appSlug: "google-chat",
    serverUrl: "https://chatmcp.googleapis.com/mcp/v1",
    capability: "write",
    riskTier: "S4",
    scopes: [
      googleScope("chat.spaces.readonly"),
      googleScope("chat.messages.readonly"),
      googleScope("chat.messages.create"),
    ],
    writeTools: ["send_message"],
  },
  {
    profile: "people.read",
    appSlug: "google-people",
    serverUrl: "https://people.googleapis.com/mcp/v1",
    capability: "read",
    riskTier: "S3",
    scopes: [
      googleScope("directory.readonly"),
      googleScope("userinfo.profile"),
      googleScope("contacts.readonly"),
    ],
    writeTools: [],
  },
  {
    profile: "workspace-search.read",
    appSlug: "google-workspace-search",
    serverUrl: "https://workspacemcp.googleapis.com/mcp/v1",
    capability: "read",
    riskTier: "S3",
    scopes: [
      googleScope("gmail.readonly"),
      googleScope("drive.readonly"),
      googleScope("calendar.readonly"),
      googleScope("chat.messages.readonly"),
    ],
    writeTools: [],
  },
] as const satisfies ReadonlyArray<{
  profile: GoogleWorkspaceConnectorProfileId;
  appSlug: string;
  serverUrl: string;
  capability: "read" | "write" | "draft" | "archive";
  riskTier: "S3" | "S4";
  scopes: readonly string[];
  writeTools: readonly string[];
}>;
describe("AppDefinition catalog", () => {
  it("offers 1Password service-account setup with official instructions and a vaulted token", () => {
    const app = getAppStoreDefinition("1password")!;
    expect(app.name).toBe("1Password");
    expect(app.methods).toHaveLength(1);
    expect(app.methods[0]).toMatchObject({ key: "service-account", transport: "rest_api", auth: "api_key",
      credentialFields: [{ key: "authorization", label: "Paste your 1Password Service Account token", type: "password", secret: true, required: true }],
      keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " }, riskTier: "S4" });
    expect(app.methods[0]!.guidanceMd).toContain("https://www.1password.dev/service-accounts/get-started#create-a-service-account");
    expect(app.methods[0]!.tenantFields ?? []).toHaveLength(0);
  });
  it("namespaces Browser Use's hosted service as browser-use-cloud", () => {
    expect(CONNECTABLE_APP_DEFINITIONS.find(app => app.slug === "browser-use-cloud"))
      .toMatchObject({ name: "Browser Use Cloud", methods: [{ key: "cloud-v4", transport: "rest_api" }] });
    expect(APP_DEFINITIONS.some(app => app.slug === "browser-use")).toBe(false);
    expect(getAppDefinitionForUrl("https://cloud.browser-use.com/agents")?.slug).toBe("browser-use-cloud");
  });
  it("offers Anthropic runtime authentication without the unsupported REST tool method", () => {
    const anthropic = APP_DEFINITIONS.find((app) => app.slug === "anthropic")!;
    expect(anthropic.methods.map((method) => method.key)).toEqual(["ai-subscription", "ai-api_key"]);
    expect(anthropic.methods.every((method) => method.purpose === "ai" && method.transport === "runtime_auth")).toBe(true);
    expect(getAvailableConnectionMethod(anthropic, "api-key")).toBeNull();
  });

  it("offers the hosted 21st MCP with the documented custom API-key header", () => {
    const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "21st-dev")!;
    expect(app).toBeDefined();
    expect(app.categories).toEqual(["developer"]);
    expect(app.branding.logoUrl).toBe("/brands/apps/21st-dev.svg");
    expect(app.methods).toHaveLength(1);
    const connectionMethod = app.methods[0];
    expect(connectionMethod.transport).toBe("mcp_remote");
    expect(connectionMethod.auth).toBe("api_key");
    expect(connectionMethod.defaults?.serverUrl).toBe("https://21st.dev/api/mcp");
    expect(connectionMethod.keyPlacement).toEqual({ location: "header", name: "x-api-key", prefix: "" });
    expect(connectionMethod.consoleLinks?.keys).toBe("https://21st.dev/mcp");
    expect(connectionMethod.credentialFields?.[0]).toMatchObject({ key: "authorization", type: "password", secret: true, required: true });
    expect(connectionMethod.credentialFields?.[0].helperMd).toContain("get_usage.aiGenerationEnabled");
    expect(connectionMethod.guidanceMd).toContain("retired Magic");
    expect(connectionMethod.warnings?.join(" ")).toContain("credits");
  });

  it("validates all Wave 1 definitions", () =>
    expect(() => appDefinitionsSchema.parse(APP_DEFINITIONS)).not.toThrow());
  it("lists model providers as regular tagged catalog entries", () => {
    const slugs = ["openai", "anthropic", "openrouter", "boundless", "youcom-inference", "microsoft-foundry", "aws-agentcore", "xai", "antigravity", "github-copilot", "bedrock", "responses-api", "messages-api", "chat-completions-api", "local"];
    expect(APP_STORE_DEFINITIONS.filter(app => app.tags?.includes("model-provider")).map(app => app.slug).sort()).toEqual(slugs.sort());
    for (const slug of slugs) {
      const app = APP_STORE_DEFINITIONS.find(app => app.slug === slug)!;
      expect(app.methods.some(method => method.purpose === "ai" && method.transport === "runtime_auth")).toBe(true);
    }
  });

  it("keeps You.com inference separate from the hosted MCP tools", () => {
    const slug = "youcom-inference";
    expect(getAppStoreDefinition(slug)?.methods).toMatchObject([
      { purpose: "ai", transport: "runtime_auth", auth: "api_key", keyPlacement: { name: "YDC_API_KEY" } },
    ]);
    expect(getAppStoreDefinition("youcom")?.methods.some(m => m.transport === "mcp_remote")).toBe(true);
    expect(aiProviderSetupPreset(slug)).toEqual({ provider: slug });
    expect(aiConnectionCatalogSlug("openai", { kind: slug, protocol: "chat" })).toBe(slug);
  });

  it("offers Boundless as a first-class AI connector with light/dark artwork and routing preset", () => {
    const boundless = getAppStoreDefinition("boundless")!;
    expect(boundless).toBeTruthy();
    expect(boundless.name).toBe("Boundless");
    expect(boundless.categories).toEqual(["ai"]);
    expect(boundless.branding).toEqual({
      logoUrl: "/brands/apps/boundless.svg",
      darkLogoUrl: "/brands/apps/boundless-dark.svg",
    });
    expect(boundless.urlPatterns).toEqual(["https://api.inference.boundless.network/*"]);
    expect(boundless.methods).toHaveLength(1);
    expect(boundless.methods[0]).toMatchObject({
      key: "ai-api_key",
      purpose: "ai",
      transport: "runtime_auth",
      auth: "api_key",
      ai: { provider: "openai", method: "api_key" },
      keyPlacement: { location: "env", name: "BOUNDLESS_API_KEY" },
    });
    expect(aiConnectionCatalogSlug("openai", { kind: "boundless", protocol: "chat" })).toBe("boundless");
    expect(aiProviderSetupPreset("boundless")).toEqual({ provider: "boundless" });
  });

  it("contains every established provider plus the reviewed self-serve catalog", () => {
    expect(APP_DEFINITIONS.map((app) => app.slug)).toEqual(
      expect.arrayContaining([
        "zapier",
        "github",
        "discord",
        "slack",
        "microsoft-teams-bot",
        "telegram",
        "notion",
        "posthog",
        "linear",
        "google-sheets",
        "context7",
        "composio",
        "oauth-generic",
        "api-key-generic",
        "sentry",
        "vercel",
        "anthropic",
        "gmail",
        "google-drive",
        "google-docs",
        "google-slides",
        "google-calendar",
        "google-chat",
        "google-people",
        "google-workspace-search",
      ]),
    );
    expect(SELF_SERVE_MCP_CANDIDATES).toHaveLength(68);
    expect(BLOCKED_MCP_PROVIDERS.map((entry) => entry.slug)).toEqual([
      "g2",
      "vercel",
      "zomato",
      "monday",
    ]);
    const definitionSlugs = new Set(APP_DEFINITIONS.map((app) => app.slug));
    const connectableSlugs = new Set(
      CONNECTABLE_APP_DEFINITIONS.map((app) => app.slug),
    );
    expect(
      SELF_SERVE_MCP_CANDIDATES.filter(
        (entry) => !definitionSlugs.has(entry.slug),
      ),
    ).toEqual([]);
    expect(
      SELF_SERVE_MCP_CANDIDATES.filter(
        (entry) => !connectableSlugs.has(entry.slug),
      ),
    ).toEqual([]);
    for (const entry of BLOCKED_MCP_PROVIDERS.filter(entry => entry.slug !== "vercel" && entry.slug !== "monday"))
      expect(getAppStoreDefinition(entry.slug)).toBeNull();
  });
  it("separates GitHub tools from the review bot without changing the provider identity", () => {
    const github = getConnectableAppDefinition("github")!;
    const bot = getConnectableAppDefinition("github-code-review-bot")!;
    expect(github.methods.map((method) => method.key)).toEqual(["managed", "mcp-key", "github-app"]);
    expect(github.methods.every((method) => method.purpose === "tool")).toBe(true);
    expect(github.methods.find((method) => method.key === "github-app")).toMatchObject({
      transport: "mcp_remote",
      auth: "api_key",
      credentialMinter: "github_app",
      grantKinds: ["agent", "organization"],
    });
    expect(bot.name).toBe("GitHub Code Review Bot");
    expect(bot.methods).toHaveLength(1);
    expect(bot.methods[0]).toMatchObject({ provider: "github", purpose: "channel", transport: "chat_sdk" });
    expect(bot.branding).toEqual(github.branding);
    expect(bot.urlPatterns).toEqual([]);
  });
  it("separates Slack tools from Slackbot without changing the chat provider identity", () => {
    const slack = getConnectableAppDefinition("slack")!;
    const slackbot = getConnectableAppDefinition("slackbot")!;
    expect(slack.methods.map((method) => method.key)).toEqual(["mcp-oauth"]);
    expect(slack.methods.every((method) => method.purpose === "tool")).toBe(true);
    expect(slack.urlPatterns).toEqual([
      "https://mcp.slack.com/*",
      "https://app.slack.com/client/*",
    ]);
    expect(slackbot.name).toBe("Slackbot");
    expect(slackbot.methods).toHaveLength(1);
    expect(slackbot.methods[0]).toMatchObject({ provider: "slack", purpose: "channel", transport: "chat_sdk" });
    expect(slackbot.branding).toEqual(slack.branding);
    expect(slackbot.urlPatterns).toEqual([]);
  });
  it("isolates Microsoft Teams Bot under microsoft-teams-bot without colliding with aggregator Microsoft Teams", async () => {
    const { aggregatorAppIdentity } = await import("./aggregator-app-catalog.js");
    const teamsBot = getConnectableAppDefinition("microsoft-teams-bot")!;
    expect(getConnectableAppDefinition("microsoft-teams")).toBeNull();
    expect(teamsBot.name).toBe("Microsoft Teams Bot");
    expect(teamsBot.experimentalFeatureKey).toBe("enableMicrosoftTeamsBot");
    expect(teamsBot.branding).toEqual({ logoUrl: "/brands/apps/microsoft-teams.svg" });
    expect(teamsBot.urlPatterns).toEqual([]);
    expect(teamsBot.methods).toHaveLength(1);
    expect(teamsBot.methods[0]).toMatchObject({
      provider: "microsoft-teams",
      purpose: "channel",
      transport: "chat_sdk",
    });
    expect(aggregatorAppIdentity(teamsBot.slug)).toBe("microsoftteamsbot");
    expect(aggregatorAppIdentity(teamsBot.name)).toBe("microsoftteamsbot");
    expect(aggregatorAppIdentity("Microsoft Teams")).toBe("microsoftteams");
  });
  it("offers GitHub Copilot authentication as its own connector, separate from GitHub tools", () => {
    const github = getAppStoreDefinition("github")!;
    const copilot = getAppStoreDefinition("github-copilot")!;
    expect(copilot.name).toBe("GitHub Copilot");
    expect(copilot.categories).toEqual(["ai"]);
    expect(copilot.methods.map((method) => method.key)).toEqual(["copilot-token"]);
    expect(copilot.methods[0]).toMatchObject({
      purpose: "ai",
      transport: "runtime_auth",
      ai: { provider: "github", method: "api_key" },
      keyPlacement: { location: "env", name: "COPILOT_GITHUB_TOKEN" },
    });
    expect(copilot.branding.logoUrl).not.toBe(github.branding.logoUrl);
    expect(copilot.urlPatterns).toEqual([]);
    expect(github.categories).not.toContain("ai");
    expect(github.description).not.toContain("Copilot");
    expect(aiConnectionCatalogSlug("github")).toBe("github-copilot");
  });
  it("keys the Antigravity model-provider connector under antigravity with its own logo while preserving google provider storage", () => {
    const antigravity = getAppStoreDefinition("antigravity")!;
    expect(antigravity).toBeTruthy();
    expect(getAppStoreDefinition("google")).toBeNull();
    expect(antigravity.name).toBe("Antigravity");
    expect(antigravity.categories).toEqual(["ai"]);
    expect(antigravity.branding.logoUrl).toBe("/brands/apps/antigravity.svg");
    expect(antigravity.methods.map((method) => method.key)).toEqual(["ai-subscription", "ai-api_key"]);
    expect(antigravity.methods[0]).toMatchObject({
      purpose: "ai",
      transport: "runtime_auth",
      ai: { provider: "google", method: "subscription" },
    });
    expect(antigravity.methods[1]).toMatchObject({
      purpose: "ai",
      transport: "runtime_auth",
      ai: { provider: "google", method: "api_key" },
      keyPlacement: { location: "env", name: "GEMINI_API_KEY" },
    });
    expect(aiConnectionCatalogSlug("google")).toBe("antigravity");
    for (const source of ["antigravity", "google", "google-ai"]) {
      expect(aiProviderSetupPreset(source)).toEqual({ provider: "google", label: "Antigravity" });
    }
  });
  it("registers the five native chat providers with only required setup credentials", () => {
    const expected = {
      slackbot: {
        credentials: ["botToken", "signingSecret"],
        publicFields: [],
        resources: ["workspace", "channel"],
      },
      "github-code-review-bot": {
        credentials: ["appId", "privateKey"],
        publicFields: ["appId"],
        resources: ["organization", "repository"],
      },
      discord: {
        credentials: ["botToken", "applicationId", "guildId"],
        publicFields: ["applicationId", "guildId"],
        resources: ["channel"],
      },
      "microsoft-teams-bot": {
        credentials: ["clientId", "tenantId", "clientSecret"],
        publicFields: ["clientId", "tenantId"],
        resources: ["team", "channel", "chat"],
      },
      telegram: {
        credentials: ["botToken"],
        publicFields: [],
        resources: ["chat", "group", "topic"],
      },
    } as const;
    for (const [slug, contract] of Object.entries(expected)) {
      const app = CONNECTABLE_APP_DEFINITIONS.find(
        (candidate) => candidate.slug === slug,
      );
      const channel = app?.methods.find(
        (candidate) => candidate.purpose === "channel",
      );
      expect(app, slug).toBeTruthy();
      expect(channel, slug).toMatchObject({
        key: "chat-agent",
        label: "Chat with an agent",
        purpose: "channel",
        provider:
          slug === "github-code-review-bot"
            ? "github"
            : slug === "slackbot"
              ? "slack"
              : slug === "microsoft-teams-bot"
                ? "microsoft-teams"
                : slug,
        transport: "chat_sdk",
        auth: "api_key",
        ownershipModes: ["customer"],
        requiredResourceFilters: contract.resources,
      });
      expect(
        channel?.credentialFields?.map((field) => field.key),
        slug,
      ).toEqual(contract.credentials);
      expect(
        channel?.credentialFields?.every((field) => field.required),
        slug,
      ).toBe(true);
      for (const field of channel?.credentialFields ?? []) {
        if ((contract.publicFields as readonly string[]).includes(field.key))
          expect(field, `${slug}/${field.key}`).toMatchObject({
            type: "text",
            secret: false,
          });
        else expect(field.secret, `${slug}/${field.key}`).toBe(true);
      }
      expect(channel?.keyPlacement, slug).toBeUndefined();
      const toolMethods =
        app?.methods.filter(
          (candidate) => (candidate.purpose ?? "tool") === "tool",
        ) ?? [];
      expect(toolMethods, `${slug}: dedicated chat connector has no tool surface`).toEqual([]);
    }
  });
  it("documents the minimum provider-owned chat app setup without broader permissions", () => {
    const channel = (slug: string) =>
      APP_DEFINITIONS.find((app) => app.slug === slug)?.methods.find(
        (method) => method.purpose === "channel",
      );
    expect(channel("github-code-review-bot")?.guidanceMd).toContain("issue_comment");
    expect(channel("discord")?.guidanceMd).toContain("Message Content intent");
    expect(channel("discord")?.guidanceMd).toContain("Discord thread");
    expect(channel("github-code-review-bot")?.guidanceMd).toContain("pull_request");
    expect(channel("github-code-review-bot")?.guidanceMd).toContain(
      "pull_request_review_comment",
    );
    expect(channel("github-code-review-bot")?.guidanceMd).toContain(
      "installation_repositories",
    );
    expect(channel("github-code-review-bot")?.guidanceMd).toContain(
      "Generate the webhook secret in Paperclip",
    );
    expect(channel("github-code-review-bot")?.guidanceMd).toContain("SSL-verified");
    expect(channel("microsoft-teams-bot")?.guidanceMd).toContain(
      "resource-specific",
    );
    expect(channel("microsoft-teams-bot")?.guidanceMd).toContain(
      "ChannelMessage.Read.Group",
    );
    expect(channel("microsoft-teams-bot")?.guidanceMd).toContain(
      "ChatMessage.Read.Chat",
    );
    expect(channel("microsoft-teams-bot")?.guidanceMd).toContain(
      "work or school organization",
    );
    expect(channel("microsoft-teams-bot")?.guidanceMd).toContain("teams.live.com");
    expect(channel("microsoft-teams-bot")?.guidanceMd).toContain("groupChat");
    expect(channel("microsoft-teams-bot")?.guidanceMd).toContain(
      "receive every message",
    );
    expect(channel("microsoft-teams-bot")?.guidanceMd).toContain(
      "One team install covers its standard channels",
    );
    expect(channel("telegram")?.guidanceMd).toContain(
      "public Paperclip webhook endpoint",
    );
    expect(channel("slackbot")?.guidanceMd).toContain("reactions");
    expect(channel("slackbot")?.guidanceMd).toContain("direct messages");
  });
  it("keeps a complete, unique, dated evidence ledger for all 72 researched MCP providers", () => {
    // Ledger-wide date reflects the last full re-verification (2026-08-26);
    // later provider additions carry their own research evidence, but
    // bumping the shared date would overstate freshness for the other providers.
    expect(SELF_SERVE_MCP_RESEARCH.verifiedAt).toBe("2026-08-26");
    expect(SELF_SERVE_MCP_RESEARCH.entries).toHaveLength(72);
    expect(
      new Set(SELF_SERVE_MCP_RESEARCH.entries.map((entry) => entry.slug)),
    ).toHaveProperty("size", 72);
    for (const entry of SELF_SERVE_MCP_RESEARCH.entries) {
      expect(new URL(entry.docsUrl).protocol).toBe("https:");
      expect(new URL(entry.serverUrl).protocol).toBe("https:");
      expect(entry.authMode).toBeTruthy();
      expect(entry.prerequisite.length).toBeGreaterThan(10);
      expect(["S1", "S2", "S3", "S4"]).toContain(entry.riskTier);
    }
  });
  it("offers Fireflies browser sign-in and a vaulted bearer key on the same official MCP endpoint", () => {
    const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "fireflies")!;
    expect(getAppDefinitionForUrl("https://api.fireflies.ai/mcp")?.slug).toBe("fireflies");
    expect(app.methods.map((method) => method.key)).toEqual(["mcp-oauth", "mcp-api-key"]);
    expect(app.methods[0]).toMatchObject({
      transport: "mcp_remote", auth: "oauth", ownershipModes: ["dcr"],
      defaults: { serverUrl: "https://api.fireflies.ai/mcp", scopesHint: ["email", "profile"] },
    });
    expect(app.methods[1]).toMatchObject({
      auth: "api_key", defaults: { serverUrl: "https://api.fireflies.ai/mcp" },
      credentialFields: [{ key: "authorization", secret: true, type: "password", required: true }],
      keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
    });
  });

  it("supports organization tokens and OAuth for the official read-only Enterpret MCP", () => {
    const app = CONNECTABLE_APP_DEFINITIONS.find(
      (entry) => entry.slug === "enterpret",
    )!;
    expect(
      getAppDefinitionForUrl("https://wisdom-api.enterpret.com/server/mcp")
        ?.slug,
    ).toBe("enterpret");
    // Both methods target the official read-only MCP, not the beta Agent MCP.
    expect(app.methods.map((method) => method.key)).toEqual([
      "mcp-api-key",
      "mcp-oauth",
    ]);
    expect(app.redirectConstraints).toBe("https-or-loopback-http");
    expect(APP_STORE_HIDDEN_SLUGS.has("enterpret")).toBe(false);
    expect(app.availability?.available).not.toBe(false);
    expect(app.ownershipAvailability?.dcr).not.toBe(false);
    expect(getAvailableConnectionMethods(app).map((method) => method.key)).toEqual([
      "mcp-api-key",
      "mcp-oauth",
    ]);
    expect(getAvailableConnectionMethod(app)?.key).toBe("mcp-api-key");
    expect(getAvailableConnectionMethod(app, "mcp-oauth")?.key).toBe("mcp-oauth");
    expect(app.methods[0]).toMatchObject({
      transport: "mcp_remote",
      auth: "api_key",
      ownershipModes: ["customer"],
      grantKinds: ["organization"],
      riskTier: "S3",
      defaults: { serverUrl: "https://wisdom-api.enterpret.com/server/mcp" },
      credentialFields: [
        { key: "authorization", type: "password", required: true, secret: true },
      ],
      keyPlacement: {
        location: "header",
        name: "Authorization",
        prefix: "Bearer ",
      },
    });
    expect(app.methods[1]).toMatchObject({
      transport: "mcp_remote",
      auth: "oauth",
      // Enterpret documents no customer-registered OAuth app, only RFC 7591.
      ownershipModes: ["dcr"],
      grantKinds: ["user"],
      riskTier: "S3",
      defaults: {
        serverUrl: "https://wisdom-api.enterpret.com/server/mcp",
        // Narrower than the "mcp:read mcp:write" the 401 challenge advertises.
        scopesHint: ["mcp:read"],
      },
    });
    // RFC 9728 -> RFC 8414 discovery resolves from the challenge, so shipping a
    // complete endpoint pair would suppress discovery permanently.
    expect(app.methods[1].defaults?.authorizationEndpoint).toBeUndefined();
    expect(app.methods[1].defaults?.tokenEndpoint).toBeUndefined();
    expect(app.methods[1].label).toBe("Sign in with Enterpret");
    expect(app.methods[1].warnings?.some((w) => /broader OAuth scopes/i.test(w))).toBe(
      true,
    );
    // The definition records the placement of a credential, never a value.
    const serialized = JSON.stringify(app);
    expect(serialized).not.toMatch(/eyJ[A-Za-z0-9_-]{8,}/);
    // "Bearer " may appear only as the header prefix, never trailed by a value.
    expect(serialized.match(/Bearer[^"]*/g)).toEqual(["Bearer "]);
    for (const method of app.methods)
      for (const credentialField of method.credentialFields ?? [])
        expect(credentialField).not.toHaveProperty("defaultValue");
  });

  it("exposes Make with its reviewed browser OAuth and MCP token alternatives", () => {
    const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "make");
    expect(app).toBeTruthy();
    expect(APP_STORE_HIDDEN_SLUGS.has("make")).toBe(false);
    expect(CONNECTABLE_APP_DEFINITIONS.some((entry) => entry.slug === "make")).toBe(true);
    expect(getAvailableConnectionMethods(app!).map((method) => method.key)).toEqual([
      "mcp-oauth",
      "mcp-api-token",
    ]);
    expect(app!.methods[0]).toMatchObject({
      transport: "mcp_remote",
      auth: "oauth",
      ownershipModes: ["dcr"],
      defaults: { serverUrl: "https://mcp.make.com" },
    });
    expect(app!.methods[1]).toMatchObject({
      transport: "mcp_remote",
      auth: "api_key",
      ownershipModes: ["customer"],
      defaults: { serverUrlTemplate: "https://{zone}/mcp" },
      keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
    });
  });

  it("uses the reviewed current endpoints and configuration modes", () => {
    const method = (slug: string, key?: string) =>
      APP_DEFINITIONS.find((app) => app.slug === slug)?.methods.find(
        (candidate) => !key || candidate.key === key,
      );
    expect(method("jira")?.defaults?.serverUrl).toBe(
      "https://mcp.atlassian.com/v1/mcp/authv2",
    );
    expect(method("jira")?.defaults?.scopesHint).toEqual([
      "read:me",
      "read:account",
      "offline_access",
      "email",
      "read:jira-work",
      "write:jira-work",
      "search:confluence",
      "read:confluence-user",
      "read:page:confluence",
      "write:page:confluence",
      "read:comment:confluence",
      "write:comment:confluence",
      "read:space:confluence",
      "read:hierarchical-content:confluence",
      "write:component:compass",
      "read:component:compass",
      "read:scorecard:compass",
      "write:scorecard:compass",
      "read:event:compass",
      "read:metric:compass",
      "read:all:twg",
      "write:all:twg",
    ]);
    expect(method("cloudinary")?.defaults?.serverUrl).toBe(
      "https://asset-management.mcp.cloudinary.com/mcp",
    );
    expect(method("kernel")?.defaults?.serverUrl).toBe(
      "https://mcp.onkernel.com/mcp",
    );
    expect(method("resend")?.defaults?.serverUrl).toBe(
      "https://mcp.resend.com/mcp",
    );
    expect(method("clickhouse")?.defaults?.serverUrl).toBe(
      "https://mcp.clickhouse.cloud/clickstack",
    );
    expect(method("clickhouse")?.tenantFields?.[0]?.transport).toEqual({
      location: "header",
      name: "x-service-id",
    });
    expect(method("mem0")).toMatchObject({
      auth: "api_key",
      keyPlacement: {
        location: "header",
        name: "Authorization",
        prefix: "Bearer ",
      },
    });
    expect(method("mem0")?.defaults?.serverUrl).toBe(
      "https://mcp.mem0.ai/mcp/",
    );
    expect(method("xero")?.defaults?.scopesHint).toEqual([
      "openid",
      "profile",
      "email",
      "offline_access",
      "accounting.settings",
      "accounting.invoices.read",
      "accounting.reports.aged.read",
      "accounting.reports.balancesheet.read",
      "accounting.reports.profitandloss.read",
    ]);
    expect(
      APP_DEFINITIONS.find((app) => app.slug === "pagerduty")?.methods.map(
        (candidate) => ({
          key: candidate.key,
          serverUrl: candidate.defaults?.serverUrl,
        }),
      ),
    ).toEqual([
      { key: "mcp-api-key-us", serverUrl: "https://mcp.pagerduty.com/mcp" },
      { key: "mcp-api-key-eu", serverUrl: "https://mcp.eu.pagerduty.com/mcp" },
    ]);
    expect(method("context7")).toMatchObject({
      auth: "none",
      defaults: { serverUrl: "https://mcp.context7.com/mcp" },
    });
    expect(
      APP_DEFINITIONS.find((app) => app.slug === "planetscale")?.methods.map(
        (candidate) => candidate.key,
      ),
    ).toEqual(["mcp-oauth", "mcp-insights-only"]);
    const postman = APP_DEFINITIONS.find((app) => app.slug === "postman");
    expect(postman?.methods.map((candidate) => candidate.key)).toEqual([
      "mcp-oauth-minimal",
      "mcp-oauth-code",
      "mcp-oauth-full",
      "mcp-eu-key-minimal",
      "mcp-eu-key-code",
      "mcp-eu-key-full",
    ]);
    expect(getAvailableConnectionMethod(postman!)?.key).toBe("mcp-oauth-full");
    expect(
      postman?.methods
        .filter((candidate) => candidate.auth === "api_key")
        .every(
          (candidate) =>
            candidate.keyPlacement?.name === "Authorization" &&
            candidate.keyPlacement.prefix === "Bearer ",
        ),
    ).toBe(true);
    expect(
      method("supabase")?.tenantFields?.find(
        (field) => field.key === "readOnly",
      )?.defaultValue,
    ).toBe(false);
    expect(method("asana")).toMatchObject({
      key: "managed", ownershipModes: ["platform_shared"], connectorProfile: "asana.mcp",
      defaults: { serverUrl: "https://mcp.asana.com/v2/mcp", scopesHint: ["default"] },
    });
    expect(APP_DEFINITIONS.find((app) => app.slug === "asana")?.methods[1]).toMatchObject({
      key: "mcp-own-oauth", ownershipModes: ["customer"], oauthClientSecretRequired: true,
      defaults: { discoveryUrl: "https://mcp.asana.com/.well-known/oauth-protected-resource/v2" },
      consoleLinks: { register: "https://app.asana.com/0/my-apps" },
    });
    expect(method("linear")?.ownershipModes).toEqual(["dcr", "customer"]);
    expect(method("sentry")).toMatchObject({
      key: "mcp-oauth",
      defaults: {
        serverUrl: "https://mcp.sentry.dev/mcp",
        discoveryUrl: "https://mcp.sentry.dev/.well-known/oauth-protected-resource/mcp",
      },
    });
    // A user auth token does not expire with the 30-day browser grant. The
    // hosted server reserves `Bearer` for its own OAuth tokens.
    expect(APP_DEFINITIONS.find((app) => app.slug === "sentry")?.methods[1]).toMatchObject({
      key: "mcp-user-token",
      transport: "mcp_remote",
      auth: "api_key",
      defaults: { serverUrl: "https://mcp.sentry.dev/mcp" },
      keyPlacement: { location: "header", name: "Authorization", prefix: "Sentry-Bearer " },
    });
    expect(method("zapier")).toMatchObject({
      key: "generated-url",
      auth: "none",
      defaults: {},
    });
    expect(method("zapier")?.credentialFields).toBeUndefined();
    expect(
      APP_DEFINITIONS.find((app) => app.slug === "youcom")?.methods.map(
        (candidate) => candidate.key,
      ),
    ).toEqual(["mcp-oauth", "mcp-api-key", "mcp-free"]);
    expect(method("youcom")?.defaults?.serverUrl).toBe("https://api.you.com/mcp");
    expect(method("youcom", "mcp-api-key")).toMatchObject({
      auth: "api_key",
      keyPlacement: {
        location: "header",
        name: "Authorization",
        prefix: "Bearer ",
      },
    });
    expect(method("youcom", "mcp-free")).toMatchObject({
      auth: "none",
      defaults: { serverUrl: "https://api.you.com/mcp?profile=free" },
    });
    expect(method("youcom", "mcp-free")?.credentialFields).toBeUndefined();
    expect(
      APP_DEFINITIONS.find((app) => app.slug === "telem")?.methods.map(
        (candidate) => candidate.key,
      ),
    ).toEqual(["mcp-api-key"]);
    expect(method("telem")).toMatchObject({
      auth: "api_key",
      defaults: { serverUrl: "https://mcp.telem.ai/mcp" },
      keyPlacement: {
        location: "header",
        name: "Authorization",
        prefix: "Bearer ",
      },
      consoleLinks: { keys: "https://app.telem.ai" },
    });
    expect(
      method("telem")?.tenantFields?.map((field) => [
        field.key,
        field.required ?? false,
        field.transport?.location,
        field.transport?.name,
      ]),
    ).toEqual([
      ["autoRouting", false, "header", "X-Telem-Auto-Routing"],
      ["tier", false, "header", "X-Telem-Tier"],
      ["providersInclude", false, "header", "X-Telem-Providers-Include"],
      ["providersExclude", false, "header", "X-Telem-Providers-Exclude"],
    ]);
  });
  it("uses discovery-first Notion MCP OAuth metadata", () => {
    const notion = APP_DEFINITIONS.find((app) => app.slug === "notion");
    expect(notion?.redirectConstraints).toBe("https-or-loopback-http");
    expect(notion?.methods[0]?.defaults).toEqual({
      serverUrl: "https://mcp.notion.com/mcp",
      scopesHint: ["default"],
    });
  });
  it("preserves required Linear OAuth scopes", () =>
    expect(
      APP_DEFINITIONS.find((app) => app.slug === "linear")?.methods[0]?.defaults
        ?.scopesHint,
    ).toEqual(["read", "write"]));
  it("limits Ask-first defaults to reviewed high-risk connection methods", () => {
    for (const app of APP_DEFINITIONS)
      for (const method of app.methods) {
        if (
          app.slug === "enterpret" ||
          app.slug === "spreadjam" ||
          app.slug === "okara" ||
          app.slug === "kitful" ||
          app.slug === "lovable" ||
          app.slug === "higgsfield" ||
          app.slug === "openclips" ||
          app.slug === "greptile" ||
          app.slug === "x" ||
          (app.slug === "gmail" && method.capabilityProfile?.key === "archive")
        ) {
          expect(recommendedDefaultsForApp(app, method.key)).toEqual({
            access: "all_agents",
            askFirstRiskLevels: ["write", "destructive"],
          });
          continue;
        }
        expect(recommendedDefaultsForApp(app, method.key)).toEqual({
          access: "all_agents",
          askFirstRiskLevels: [],
        });
      }
  });
  it("defaults explicit read/write capability groups to their write-capable method", () => {
    const drive = APP_DEFINITIONS.find((app) => app.slug === "google-drive")!;
    const gmail = APP_DEFINITIONS.find((app) => app.slug === "gmail")!;
    expect(getAvailableConnectionMethod(drive)?.key).toBe(
      "customer-write-oauth",
    );
    expect(getAvailableConnectionMethod(gmail)?.key).toBe(
      "customer-draft-oauth",
    );
    expect(gmail.methods.filter((method) => method.capabilityProfile?.key === "archive")
      .map((method) => method.key)).toEqual(["paperclip-archive", "customer-archive-oauth"]);
    expect(
      getRecommendedConnectionMethod(
        drive.methods.filter((candidate) =>
          candidate.ownershipModes.includes("customer"),
        ),
      )?.key,
    ).toBe("customer-write-oauth");
    expect(
      getRecommendedConnectionMethod(
        gmail.methods.filter((candidate) =>
          [
            "paperclip-read",
            "customer-read-oauth",
            "customer-draft-oauth",
          ].includes(candidate.key),
        ),
      )?.key,
    ).toBe("customer-draft-oauth");
    expect(
      getRecommendedConnectionMethod(
        gmail.methods.filter(
          (candidate) => candidate.capabilityProfile?.key === "draft",
        ),
      )?.key,
    ).toBe("paperclip-draft");
    expect(
      getRecommendedConnectionMethod(
        gmail.methods.filter(
          (candidate) =>
            candidate.capabilityProfile?.key === "draft" &&
            candidate.ownershipModes.includes("customer"),
        ),
      )?.key,
    ).toBe("customer-draft-oauth");
  });
  it("explains Google Workspace Developer Preview enrollment before connection", () => {
    const googleWorkspaceMcpSlugs = [
      "gmail",
      "google-drive",
      "google-docs",
      "google-sheets",
      "google-slides",
      "google-calendar",
      "google-chat",
      "google-people",
      "google-workspace-search",
    ];
    for (const slug of googleWorkspaceMcpSlugs) {
      const prerequisite = APP_DEFINITIONS.find(
        (app) => app.slug === slug,
      )?.setupPrerequisite;
      expect(prerequisite?.actionUrl, slug).toBe(
        "https://developers.google.com/workspace/preview",
      );
      expect(prerequisite?.description, slug).toContain(
        "does not enable unrelated Paperclip customers",
      );
      expect(prerequisite?.steps?.join(" "), slug).toContain(
        "final project-registration email",
      );
    }
  });
  it("withholds unverified and reserved providers from the app store without deleting their definitions", () => {
    expect([...APP_STORE_HIDDEN_SLUGS].sort()).toEqual([
      "beehiiv",
      "brex",
      "candid",
      "clickup",
      "egnyte",
      "embat",
      "klaviyo",
      "manufact",
      "oreilly",
      "planetscale",
      "razorpay",
      "similarweb",
      "xero",
    ]);
    expect(APP_STORE_DEFINITIONS).toHaveLength(338);
    const connectableSlugs = new Set(
      CONNECTABLE_APP_DEFINITIONS.map((entry) => entry.slug),
    );
    const storeSlugs = new Set(
      APP_STORE_DEFINITIONS.map((entry) => entry.slug),
    );
    for (const slug of APP_STORE_HIDDEN_SLUGS) {
      expect(connectableSlugs.has(slug), slug).toBe(true);
      expect(storeSlugs.has(slug), slug).toBe(false);
    }
  });
  it("ships matching local artwork for every store-visible provider", () => {
    const uiPublic = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../ui/public",
    );
    const manifest = JSON.parse(
      fs.readFileSync(path.join(uiPublic, "brands/apps/manifest.json"), "utf8"),
    ) as {
      providers: Array<{
        slug: string;
        catalogVisible: boolean;
        localAsset: string;
        darkAsset?: string;
      }>;
    };
    const visible = manifest.providers.filter((entry) => entry.catalogVisible);
    expect(visible).toHaveLength(APP_STORE_DEFINITIONS.length);
    expect(new Set(visible.map((entry) => entry.slug))).toHaveProperty(
      "size",
      visible.length,
    );
    expect(new Set(APP_STORE_DEFINITIONS.map((entry) => entry.slug))).toEqual(
      new Set(visible.map((entry) => entry.slug)),
    );
    for (const app of APP_STORE_DEFINITIONS) {
      const provenance = visible.find((entry) => entry.slug === app.slug)!;
      expect(provenance).toBeTruthy();
      expect(provenance.localAsset).toBe(app.branding.logoUrl);
      expect(provenance.darkAsset).toBe(app.branding.darkLogoUrl);
      expect(provenance.localAsset).toMatch(/^\/brands\/apps\/.+\.(svg|png)$/);
      expect(provenance.localAsset).not.toContain("google.com/s2/favicons");
      const asset = fs.readFileSync(path.join(uiPublic, provenance.localAsset));
      if (provenance.localAsset.endsWith(".png")) {
        expect(asset.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
        expect(asset.readUInt32BE(16)).toBeGreaterThanOrEqual(128);
        expect(asset.readUInt32BE(20)).toBeGreaterThanOrEqual(128);
      } else {
        const svg = asset.toString("utf8");
        expect(svg.trimStart()).toMatch(/^(?:<\?xml[^?]*\?>\s*)?<svg\b/);
        expect(svg).not.toMatch(/<script|<foreignObject|\son[a-z]+\s*=/i);
      }
      if (provenance.darkAsset)
        expect(fs.existsSync(path.join(uiPublic, provenance.darkAsset))).toBe(
          true,
        );
    }
  });
  it("keeps every researched self-serve candidate implemented while blocked providers stay out of Browse", () => {
    const definitions = new Map(
      CONNECTABLE_APP_DEFINITIONS.map((entry) => [entry.slug, entry]),
    );
    for (const candidate of SELF_SERVE_MCP_CANDIDATES)
      expect(appSupportsCatalogSetup(definitions.get(candidate.slug))).toBe(
        true,
      );
    for (const blocked of BLOCKED_MCP_PROVIDERS) {
      if (blocked.slug === "vercel") {
        expect(getAppStoreDefinition(blocked.slug)?.methods).toMatchObject([{ key: "rest-api-key", transport: "rest_api" }]);
      } else if (blocked.slug === "monday") {
        expect(getAppStoreDefinition(blocked.slug)?.methods).toMatchObject([
          { key: "rest-api-key", transport: "rest_api" },
          { key: "mcp-oauth", transport: "mcp_remote" },
        ]);
      } else expect(getAppStoreDefinition(blocked.slug)).toBeNull();
    }
  });
  it("keeps all Google Workspace profiles aligned with their app, endpoint, scopes, ownership, risk, and write policy", () => {
    expect(GOOGLE_WORKSPACE_CONNECTOR_PROFILE_IDS).toEqual(
      [...GOOGLE_WORKSPACE_PROFILE_EXPECTATIONS.map((entry) => entry.profile), "workspace.all"],
    );
    expect(Object.keys(GOOGLE_WORKSPACE_CONNECTOR_PROFILES)).toEqual([
      ...GOOGLE_WORKSPACE_CONNECTOR_PROFILE_IDS,
    ]);
    for (const expected of GOOGLE_WORKSPACE_PROFILE_EXPECTATIONS) {
      expect(
        GOOGLE_WORKSPACE_CONNECTOR_PROFILES[expected.profile],
        expected.profile,
      ).toEqual({
        appSlug: expected.appSlug,
        serverUrl: expected.serverUrl,
        scopes: expected.scopes,
        writeTools: expected.writeTools,
      });
      const app = APP_DEFINITIONS.find(
        (candidate) => candidate.slug === expected.appSlug,
      );
      const managed = app?.methods.find(
        (method) => method.connectorProfile === expected.profile,
      );
      expect(managed, expected.profile).toMatchObject({
        auth: "oauth",
        oauthStrategy: "paperclip_cloud_connector",
        connectorProfile: expected.profile,
        capabilityProfile: { key: expected.capability },
        grantKinds: ["user", "organization"],
        ownershipModes: ["platform_shared"],
        defaults: {
          serverUrl: expected.serverUrl,
          scopesHint: expected.scopes,
        },
        riskTier: expected.riskTier,
      });
      expect(managed?.riskTier, `${expected.profile}:write-risk`).toBe(
        expected.writeTools.length > 0 ? "S4" : "S3",
      );
      const customer = app?.methods.find(
        (method) =>
          method.auth === "oauth" &&
          method.oauthStrategy === undefined &&
          method.capabilityProfile?.key === expected.capability,
      );
      expect(customer, `${expected.profile}:customer-fallback`).toMatchObject({
        grantKinds: ["user", "organization"],
        ownershipModes: ["customer"],
        defaults: {
          serverUrl: expected.serverUrl,
          scopesHint: expected.scopes,
        },
        riskTier: expected.riskTier,
      });
    }
  });
  it("configures Shopify's current UCP and compatibility MCP methods without OAuth", () => {
    const shopify = APP_DEFINITIONS.find((app) => app.slug === "shopify");
    expect(shopify?.methods.map((method) => method.key)).toEqual([
      "ucp-commerce",
      "storefront-mcp",
    ]);
    const ucp = shopify?.methods[0];
    const compatibility = shopify?.methods[1];
    expect(ucp).toMatchObject({
      auth: "none",
      defaults: {
        serverUrlTemplate: "https://{storeDomain}/api/ucp/mcp",
        toolArgumentDefaults: {
          meta: {
            "ucp-agent": {
              profile:
                "https://shopify.dev/ucp/agent-profiles/examples/2026-04-08/valid-with-capabilities.json",
            },
          },
        },
      },
      tenantFields: [
        expect.objectContaining({ key: "storeDomain", required: true }),
      ],
    });
    expect(compatibility).toMatchObject({
      auth: "none",
      defaults: { serverUrlTemplate: "https://{storeDomain}/api/mcp" },
    });
    expect(
      resolveConnectionMethodServerUrl(ucp!, {
        storeDomain: "paperclip-demo.myshopify.com",
      }),
    ).toBe("https://paperclip-demo.myshopify.com/api/ucp/mcp");
    expect(
      resolveConnectionMethodServerUrl(compatibility!, {
        storeDomain: "paperclip-demo.myshopify.com",
      }),
    ).toBe("https://paperclip-demo.myshopify.com/api/mcp");
    expect(resolveConnectionMethodServerUrl(ucp!, {})).toBeNull();
    expect(shopify?.setupPrerequisite).toMatchObject({
      title: "Launch the storefront before connecting",
      actionUrl: "https://admin.shopify.com/",
    });
    expect(shopify?.setupPrerequisite?.steps?.join(" ")).toContain(
      "Storefront visibility to Public",
    );
  });
  it("offers PostHog OAuth and API-key methods with zero-config defaults and advanced narrowing", () => {
    const posthog = APP_DEFINITIONS.find((app) => app.slug === "posthog");
    expect(posthog?.methods.map((method) => method.key)).toEqual([
      "mcp-oauth",
      "mcp-api-key",
    ]);
    for (const method of posthog?.methods ?? []) {
      const projectField = method.tenantFields?.find(
        (field) => field.key === "projectId",
      );
      expect(method.riskTier).toBe("S3");
      expect(
        method.tenantFields?.find((field) => field.key === "readOnly"),
      ).toMatchObject({ defaultValue: false, advanced: true });
      expect(projectField).toMatchObject({
        advanced: true,
        transport: { location: "header", name: "x-posthog-project-id" },
      });
      expect(projectField?.required).not.toBe(true);
      expect(
        method.tenantFields
          ?.filter((field) => field.advanced)
          .map((field) => field.key),
      ).toEqual(["projectId", "readOnly", "features", "tools"]);
      expect(
        method.tenantFields?.find((field) => field.key === "mode"),
      ).toMatchObject({
        hidden: true,
        defaultValue: "tools",
        transport: { location: "query", name: "mode" },
      });
      expect(method.configRequirements).toBeUndefined();
      expect(method.requiredResourceFilters).toBeUndefined();
      expect(method.guidanceMd).toContain("optional advanced controls");
    }
  });
  it("connects Braintrust US and EU with discovered OAuth or a vaulted bearer key", () => {
    const braintrust = getConnectableAppDefinition("braintrust")!;
    expect(getAppStoreDefinition("braintrust")).toBe(braintrust);
    expect(braintrust).toMatchObject({
      name: "Braintrust",
      categories: ["developer", "data"],
      urlPatterns: ["https://api.braintrust.dev/*", "https://api-eu.braintrust.dev/*"],
      docsUrl: "https://www.braintrust.dev/docs/integrations/developer-tools/mcp",
      redirectConstraints: "https-or-loopback-http",
      branding: {
        logoUrl: "/brands/apps/braintrust.png",
        darkLogoUrl: "/brands/apps/braintrust-dark.png",
      },
    });
    expect(braintrust.methods.map((method) => method.key)).toEqual([
      "mcp-oauth", "mcp-api-key", "mcp-eu-oauth", "mcp-eu-api-key",
    ]);
    expect(getAvailableConnectionMethod(braintrust)?.key).toBe("mcp-oauth");
    for (const method of braintrust.methods) {
      const region = method.key.startsWith("mcp-eu-") ? "EU" : "US";
      const host = region === "EU" ? "api-eu.braintrust.dev" : "api.braintrust.dev";
      const serverUrl = `https://${host}/mcp`;
      expect(getAvailableConnectionMethod(braintrust, method.key)).toBe(method);
      expect(resolveConnectionMethodServerUrl(method, {})).toBe(serverUrl);
      expect(getAppDefinitionForUrl(serverUrl)?.slug).toBe("braintrust");
      expect(method).toMatchObject({
        transport: "mcp_remote", riskTier: "S4",
        capabilityProfile: { key: "write", label: "Read and write" },
        defaults: { serverUrl },
      });
      expect(method.label).toContain(region);
      expect(method.tenantFields).toBeUndefined();
      expect(method.requiredResourceFilters).toBeUndefined();
      expect(method.grantKinds).toBeUndefined();
      expect(method.credentialSources).toBeUndefined();
      expect(recommendedDefaultsForApp(braintrust, method.key)).toEqual({
        access: "all_agents", askFirstRiskLevels: [],
      });
      expect(method.warnings?.join(" ")).toContain("permanently delete");
      expect(method.warnings?.join(" ")).toContain("credits");
      if (method.auth === "oauth") {
        expect(method.ownershipModes).toEqual(["dcr"]);
        expect(method.defaults).toEqual({
          serverUrl,
          discoveryUrl: `https://${host}/.well-known/oauth-protected-resource/mcp`,
          scopesHint: ["mcp"],
        });
        expect(method.credentialFields).toBeUndefined();
      } else {
        expect(method.auth).toBe("api_key");
        expect(method.ownershipModes).toEqual(["customer"]);
        expect(method.defaults).toEqual({ serverUrl });
        expect(method.keyPlacement).toEqual({
          location: "header", name: "Authorization", prefix: "Bearer ",
        });
        expect(method.credentialFields).toEqual([
          expect.objectContaining({
            key: "authorization", type: "password", required: true, secret: true,
            helperMd: expect.stringContaining("reads and writes"),
          }),
        ]);
      }
    }
    expect(getAppDefinitionForUrl("https://api.braintrust.dev.example.com/mcp")).toBeNull();
  });
  it("connects Neon's hosted server with optional project pinning and read-only mode", () => {
    const neon = APP_DEFINITIONS.find((app) => app.slug === "neon")!;
    expect(neon).toMatchObject({
      name: "Neon",
      categories: ["data"],
      urlPatterns: ["https://mcp.neon.tech/*"],
      docsUrl: "https://neon.com/docs/ai/neon-mcp-server",
      redirectConstraints: "https-or-loopback-http",
      branding: { logoUrl: "/brands/apps/neon.png" },
    });
    expect(neon.branding.darkLogoUrl).toBeUndefined();
    expect(APP_STORE_DEFINITIONS.some((app) => app.slug === "neon")).toBe(true);
    expect(neon.methods.map((candidate) => candidate.key)).toEqual([
      "mcp-oauth",
      "mcp-api-key",
    ]);
    const [oauth, apiKey] = neon.methods;
    expect(oauth).toMatchObject({
      auth: "oauth",
      ownershipModes: ["dcr"],
      riskTier: "S4",
      requiredResourceFilters: ["project"],
      defaults: {
        serverUrl: "https://mcp.neon.tech/mcp",
        scopesHint: ["read", "write"],
      },
    });
    expect(apiKey).toMatchObject({
      auth: "api_key",
      ownershipModes: ["customer"],
      riskTier: "S4",
      defaults: { serverUrl: "https://mcp.neon.tech/mcp" },
      keyPlacement: {
        location: "header",
        name: "Authorization",
        prefix: "Bearer ",
      },
      consoleLinks: {
        keys: "https://console.neon.tech/app/settings/api-keys",
      },
    });
    expect(apiKey!.credentialFields).toEqual([
      expect.objectContaining({
        key: "authorization",
        type: "password",
        secret: true,
        required: true,
      }),
    ]);
    for (const method of neon.methods) {
      // Nothing is required on the default path: both narrowing controls are
      // optional and folded under Advanced, and the provider enforces them.
      expect(method.tenantFields?.map((field) => field.key)).toEqual([
        "projectId",
        "readOnly",
      ]);
      expect(method.tenantFields?.every((field) => field.advanced && !field.required)).toBe(true);
      expect(method.tenantFields?.[0]).toMatchObject({
        type: "text",
        validation: { pattern: "^[a-z0-9-]+$", maxLength: 64 },
        transport: { location: "query", name: "projectId" },
      });
      expect(method.tenantFields?.[1]).toMatchObject({
        type: "checkbox",
        defaultValue: false,
        transport: {
          location: "query",
          name: "readonly",
          format: "boolean",
          omitFalse: true,
        },
      });
      expect(method.warnings?.length).toBe(2);
    }
  });
  it("connects Ditto's hosted server with browser sign-in or a workspace API key", () => {
    const ditto = APP_DEFINITIONS.find((app) => app.slug === "ditto")!;
    expect(ditto).toMatchObject({
      name: "Ditto",
      categories: ["content"],
      urlPatterns: ["https://api.dittowords.com/*"],
      docsUrl: "https://developer.dittowords.com/guides/connect-the-mcp",
      branding: { logoUrl: "/brands/apps/ditto.png" },
      redirectConstraints: "https-or-loopback-http",
    });
    expect(APP_STORE_DEFINITIONS.some((app) => app.slug === "ditto")).toBe(true);
    expect(ditto.methods.map((method) => method.key)).toEqual(["mcp-oauth", "mcp-api-key"]);
    const [oauth, apiKey] = ditto.methods;
    expect(oauth).toMatchObject({
      transport: "mcp_remote",
      auth: "oauth",
      ownershipModes: ["dcr"],
      riskTier: "S4",
      // Ditto signs in through Auth0, which issues a refresh token only for
      // offline_access.
      defaults: {
        serverUrl: "https://api.dittowords.com/v2/mcp",
        scopesHint: ["openid", "profile", "email", "offline_access"],
      },
    });
    expect(apiKey).toMatchObject({
      transport: "mcp_remote",
      auth: "api_key",
      ownershipModes: ["customer"],
      riskTier: "S4",
      defaults: { serverUrl: "https://api.dittowords.com/v2/mcp" },
      // Ditto API keys use the `token` scheme, not `Bearer`.
      keyPlacement: { location: "header", name: "Authorization", prefix: "token " },
      consoleLinks: { keys: "https://app.dittowords.com/developers" },
    });
    expect(apiKey!.credentialFields).toEqual([
      expect.objectContaining({ key: "authorization", type: "password", secret: true, required: true }),
    ]);
    expect(apiKey!.credentialFields?.[0]?.helperMd).toContain("set delete and link actions to Ask first");
    for (const method of ditto.methods) {
      // The access step shows the profile description before sign-in.
      expect(method.capabilityProfile).toMatchObject({
        key: "write",
        description: expect.stringContaining("cannot be undone"),
      });
      expect(method.tenantFields ?? []).toEqual([]);
      expect(method.warnings).toHaveLength(2);
    }
  });
  it("connects Unikraft Cloud's published HTTP APIs with an organization API token", () => {
    const unikraft = APP_DEFINITIONS.find((app) => app.slug === "unikraft")!;
    expect(unikraft).toMatchObject({
      name: "Unikraft",
      categories: ["developer"],
      urlPatterns: ["https://console.unikraft.com/*", "https://*.unikraft.cloud/*"],
      docsUrl: "https://unikraft.com/docs/api/platform/v1",
      branding: { logoUrl: "/brands/apps/unikraft.svg" },
    });
    expect(APP_STORE_DEFINITIONS.some((app) => app.slug === "unikraft")).toBe(true);
    expect(CONNECTABLE_APP_DEFINITIONS.some((app) => app.slug === "unikraft")).toBe(true);
    expect(unikraft.methods.map((method) => method.key)).toEqual(["api-token"]);
    const [method] = unikraft.methods;
    expect(method).toMatchObject({
      transport: "rest_api",
      auth: "api_key",
      ownershipModes: ["customer"],
      riskTier: "S4",
      defaults: { serverUrl: "https://controlplane.unikraft.cloud/v1" },
      keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
    });
    expect(method!.credentialFields).toEqual([
      expect.objectContaining({ key: "authorization", type: "password", secret: true, required: true }),
    ]);
    // The key form renders credential helper text, not method warnings.
    expect(method!.credentialFields?.[0]?.helperMd).toContain("running sandbox commands and deleting resources");
    // The default metro is optional: setup asks only for the token.
    expect(method!.tenantFields).toEqual([
      expect.objectContaining({ key: "metro", type: "select", advanced: true, defaultValue: "fra" }),
    ]);
    expect(method!.tenantFields?.[0]?.options?.map((option) => option.value)).toEqual(["dal", "fra", "sfo", "sin", "was"]);
  });
  it("connects Circleback's hosted server with browser sign-in and its documented read/write scopes", () => {
    const circleback = APP_DEFINITIONS.find((app) => app.slug === "circleback")!;
    expect(circleback).toMatchObject({
      name: "Circleback",
      categories: ["productivity"],
      urlPatterns: ["https://circleback.ai/*", "https://app.circleback.ai/*"],
      docsUrl: "https://circleback.ai/docs/support/platform/circleback-mcp",
      branding: { logoUrl: "/brands/apps/circleback.png" },
      redirectConstraints: "https-or-loopback-http",
    });
    expect(APP_STORE_DEFINITIONS.some((app) => app.slug === "circleback")).toBe(true);
    expect(CONNECTABLE_APP_DEFINITIONS.some((app) => app.slug === "circleback")).toBe(true);
    // Circleback documents no API key for its MCP server.
    expect(circleback.methods).toHaveLength(1);
    expect(circleback.methods[0]).toMatchObject({
      key: "mcp-oauth",
      label: "Sign in with Circleback",
      transport: "mcp_remote",
      auth: "oauth",
      ownershipModes: ["dcr"],
      riskTier: "S3",
      // `user` alone is read-only; write tools then ask the user to reconnect.
      defaults: { serverUrl: "https://circleback.ai/api/mcp", scopesHint: ["user", "user:write"] },
      capabilityProfile: { key: "write", description: expect.stringContaining("Set share and delete actions to Ask first") },
    });
    expect(circleback.methods[0]!.tenantFields ?? []).toEqual([]);
    expect(circleback.methods[0]!.warnings).toEqual([
      expect.stringContaining("A Circleback account"),
      expect.stringContaining("anyone with the link"),
    ]);
  });
  it("connects Kitful's hosted server with browser sign-in and reviewed credit and publish actions", () => {
    const kitful = APP_DEFINITIONS.find((app) => app.slug === "kitful")!;
    expect(kitful).toMatchObject({
      name: "Kitful",
      categories: ["content"],
      urlPatterns: ["https://kitful.ai/mcp"],
      docsUrl: "https://kitful.ai/docs/integrations/mcp",
      branding: { logoUrl: "/brands/apps/kitful.svg" },
      redirectConstraints: "https-or-loopback-http",
    });
    expect(APP_STORE_DEFINITIONS.some((app) => app.slug === "kitful")).toBe(true);
    expect(getAppDefinitionForUrl("https://kitful.ai/mcp")?.slug).toBe("kitful");
    expect(kitful.methods).toHaveLength(1);
    expect(kitful.methods[0]).toMatchObject({
      key: "mcp-oauth",
      label: "Sign in with Kitful",
      transport: "mcp_remote",
      auth: "oauth",
      ownershipModes: ["dcr"],
      riskTier: "S4",
      defaults: { serverUrl: "https://kitful.ai/mcp", scopesHint: ["mcp:read", "mcp:write"] },
      capabilityProfile: { key: "write", description: expect.stringContaining("Ask first") },
    });
    expect(kitful.reviewedTools?.read).toHaveLength(10);
    expect(kitful.reviewedTools?.write).toEqual(["add_site", "save_article", "upload_image"]);
    expect(kitful.reviewedTools?.destructive).toEqual(["write_article", "publish_article"]);
    expect(kitful.reviewedTools?.unlisted).toBe("write");
    expect(kitful.reviewedTools?.quarantineNewEntries).toBe(true);
    expect(recommendedDefaultsForApp(kitful, "mcp-oauth")).toEqual({
      access: "all_agents",
      askFirstRiskLevels: ["write", "destructive"],
    });
  });
  it("connects Gauge's hosted server with browser sign-in or an organization API key", () => {
    const gauge = APP_DEFINITIONS.find((app) => app.slug === "gauge")!;
    expect(gauge).toMatchObject({
      name: "Gauge",
      categories: ["analytics"],
      urlPatterns: ["https://app.withgauge.com/*"],
      docsUrl: "https://docs.withgauge.com/help/mcp",
      branding: { logoUrl: "/brands/apps/gauge.png" },
      redirectConstraints: "https-or-loopback-http",
    });
    expect(APP_STORE_DEFINITIONS.some((app) => app.slug === "gauge")).toBe(true);
    expect(gauge.methods.map((method) => method.key)).toEqual(["mcp-oauth", "mcp-api-key"]);
    const [oauth, apiKey] = gauge.methods;
    expect(oauth).toMatchObject({
      transport: "mcp_remote",
      auth: "oauth",
      ownershipModes: ["dcr"],
      riskTier: "S3",
      // Gauge advertises identity scopes too; only the reviewed MCP scope is
      // requested, and the organization is chosen on Gauge's consent screen.
      defaults: { serverUrl: "https://app.withgauge.com/mcp", scopesHint: ["mcp"] },
    });
    expect(apiKey).toMatchObject({
      transport: "mcp_remote",
      auth: "api_key",
      ownershipModes: ["customer"],
      riskTier: "S3",
      defaults: { serverUrl: "https://app.withgauge.com/mcp" },
      keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
    });
    expect(apiKey!.credentialFields).toEqual([
      expect.objectContaining({ key: "authorization", type: "password", secret: true, required: true }),
    ]);
    // The key form renders credential helper text, not method warnings, so the
    // publish advice must live in the helper.
    expect(apiKey!.credentialFields?.[0]?.helperMd).toContain("set publish actions to Ask first");
    for (const method of gauge.methods) {
      // One shared profile: no capability picker, but the access step shows
      // its description (with the publish warning) before sign-in.
      expect(method.capabilityProfile).toMatchObject({
        key: "write",
        description: expect.stringContaining("publish to your connected CMS"),
      });
      expect(method.tenantFields ?? []).toEqual([]);
      expect(method.warnings).toEqual([
        expect.stringContaining("one Gauge organization"),
        expect.stringContaining("publish to your connected CMS"),
      ]);
    }
  });
  it("connects Superagent's hosted server with an organization API key only", () => {
    const superagent = APP_DEFINITIONS.find((app) => app.slug === "superagent")!;
    expect(superagent).toMatchObject({
      name: "Superagent",
      categories: ["developer"],
      urlPatterns: ["https://www.superagent.sh/*"],
      docsUrl: "https://www.superagent.sh/docs/mcp",
      branding: { logoUrl: "/brands/apps/superagent.png" },
    });
    // The hosted server publishes no OAuth authorization-server metadata, so
    // there is no browser sign-in method and no OAuth redirect constraint.
    expect(superagent.redirectConstraints).toBeUndefined();
    expect(superagent.branding.darkLogoUrl).toBeUndefined();
    expect(APP_STORE_DEFINITIONS.some((app) => app.slug === "superagent")).toBe(true);
    expect(superagent.methods).toHaveLength(1);
    const [apiKey] = superagent.methods;
    expect(apiKey).toMatchObject({
      key: "mcp-api-key",
      transport: "mcp_remote",
      auth: "api_key",
      ownershipModes: ["customer"],
      riskTier: "S4",
      // The bare superagent.sh domain redirects, and some clients drop POST
      // bodies on redirect, so the www host is pinned.
      defaults: { serverUrl: "https://www.superagent.sh/mcp" },
      keyPlacement: {
        location: "header",
        name: "Authorization",
        prefix: "Bearer ",
      },
      consoleLinks: {
        keys: "https://www.superagent.sh/app/settings#api-keys",
        docs: "https://www.superagent.sh/docs/mcp",
      },
    });
    expect(apiKey!.tenantFields ?? []).toEqual([]);
    expect(apiKey!.credentialFields).toEqual([
      expect.objectContaining({
        key: "authorization",
        type: "password",
        placeholder: "sk_live_...",
        secret: true,
        required: true,
      }),
    ]);
    expect(apiKey!.credentialFields?.[0]?.helperMd).toContain("not scoped");
    expect(apiKey!.warnings).toEqual([
      expect.stringContaining("consume organization credits"),
    ]);
  });
  it("mints AWS credentials instead of placing stored keys in headers", () => {
    const aws = APP_DEFINITIONS.find((app) => app.slug === "aws")!;
    expect(aws.experimentalFeatureKey).toBeUndefined();
    for (const method of aws.methods) {
      expect(method).toMatchObject({ transport: "mcp_remote", auth: "api_key", credentialMinter: "aws_mcp" });
      expect(method.keyPlacement).toBeUndefined();
    }
    const base = aws.methods[1]!;
    expect(connectionMethodDefSchema.safeParse(base).success).toBe(true);
    expect(connectionMethodDefSchema.safeParse({ ...base, keyPlacement: { location: "header", name: "Authorization" } }).success).toBe(false);
    expect(connectionMethodDefSchema.safeParse({ ...base, auth: "oauth" }).success).toBe(false);
    expect(connectionMethodDefSchema.safeParse({ ...base, transport: "local_stdio" }).success).toBe(false);
    const { credentialMinter: _minter, ...withoutMinter } = base;
    expect(connectionMethodDefSchema.safeParse(withoutMinter).success).toBe(false);
  });
  it("requires only reviewed provider or safety-boundary configuration on the default path", () => {
    const required = APP_DEFINITIONS.flatMap((app) =>
      app.methods.flatMap((method) =>
        [...(method.tenantFields ?? []), ...(method.extensionFields ?? [])]
          .filter(
            (field) =>
              field.required && field.advanced !== true && !field.hidden,
          )
          .map((field) => `${app.slug}:${method.key}:${field.key}`),
      ),
    ).sort();
    expect(required).toEqual([
      "aws:aws-access-key:accessLevel",
      "aws:aws-access-key:endpointRegion",
      "aws:aws-role:accessLevel",
      "aws:aws-role:endpointRegion",
      "checkly:rest-api-key:accountId",
      "clickhouse:mcp-oauth:serviceId",
      "convex:rest-api-key:deployment",
      "descope:rest-api-key:projectId",
      "fibery:rest-api-key:workspace",
      "github:github-app:appId",
      "grafana:rest-api-key:stack",
      "harvest:rest-api-key:accountId",
      "honcho:mcp-api-key:workspaceId",
      "htmlcss-to-image:rest-api-key:userId",
      "hygraph:rest-api-key:contentEndpoint",
      "make:mcp-api-token:zone",
      "meilisearch:rest-api-key:projectHost",
      "mux:rest-api-key:tokenId",
      "nhost:rest-api-key:region",
      "nhost:rest-api-key:subdomain",
      "onesignal:rest-api-key:appId",
      "plausible:plausible-api-key:siteId",
      "shopify:storefront-mcp:storeDomain",
      "shopify:ucp-commerce:storeDomain",
      "stytch:api-key:projectId",
      "supabase:management-api:projectRef",
      "trello:rest-api-key:consumerKey",
      "vercel:rest-api-key:teamId",
      "weaviate:rest-api-key:clusterHost",
    ]);
  });
  it("limits Vercel Connect setup to the reviewed pilot methods", () => {
    const reviewed = APP_DEFINITIONS.flatMap((app) =>
      app.methods.flatMap((method) =>
        method.credentialSources?.vercelConnect
          ? [
              {
                slug: app.slug,
                key: method.key,
                review: method.credentialSources.vercelConnect,
              },
            ]
          : [],
      ),
    );
    expect(reviewed.map(({ slug, key }) => `${slug}:${key}`).sort()).toEqual([
      "linear:mcp-oauth",
      "notion:mcp-oauth",
      "posthog:mcp-api-key",
      "posthog:mcp-oauth",
    ]);
    expect(
      reviewed.find(({ slug }) => slug === "linear")?.review,
    ).toMatchObject({
      services: ["linear"],
      principalModes: ["user"],
      scopes: ["read", "write"],
      header: { name: "Authorization", prefix: "Bearer " },
    });
    expect(
      reviewed.find(
        ({ slug, key }) => slug === "posthog" && key === "mcp-oauth",
      )?.review.services,
    ).toEqual(["posthog", "mcp.posthog.com/mcp"]);
    expect(
      reviewed.find(
        ({ slug, key }) => slug === "posthog" && key === "mcp-api-key",
      )?.review.principalModes,
    ).toEqual(["app"]);
    expect(
      APP_DEFINITIONS.find((app) => app.slug === "vercel")?.methods.some(method => method.credentialSources?.vercelConnect),
    ).toBe(false);
  });
});


describe("Railway provider", () => {
  it("matches only the hosted endpoint and exposes one vault-backed OAuth method", () => {
    const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "railway")!;
    expect(getAppDefinitionForUrl("https://mcp.railway.com")?.slug).toBe("railway");
    for (const url of ["https://mcp.railway.com/path", "https://mcp.railway.com.evil.test", "http://mcp.railway.com"]) expect(getAppDefinitionForUrl(url)?.slug).not.toBe("railway");
    expect(app.methods).toHaveLength(1);
    expect(app.methods[0]).toMatchObject({ key: "mcp-oauth", auth: "oauth", transport: "mcp_remote", ownershipModes: ["dcr", "customer"], riskTier: "S4", defaults: { serverUrl: "https://mcp.railway.com", scopesHint: ["openid", "offline_access", "workspace:member"], oauthAuthorizationParams: { prompt: "consent" } } });
    expect(JSON.stringify(app.methods)).toContain("Live Railway qualification is pending");
  });
});


describe("Deployment connectors", () => {
  it("offers Supabase account-level MCP and project-scoped configuration", () => {
    const app = getAppStoreDefinition("supabase")!;
    expect(app.methods.map(method => method.key)).toEqual(["mcp-oauth", "mcp-api-key", "management-api"]);
    for (const method of app.methods.filter(method => method.transport === "mcp_remote")) {
      expect(method.tenantFields?.find(field => field.key === "projectRef")).toMatchObject({ advanced: true });
      expect(method.tenantFields?.find(field => field.key === "projectRef")?.required).not.toBe(true);
    }
    expect(app.methods.find(method => method.key === "management-api")).toMatchObject({
      transport: "rest_api", auth: "api_key", defaults: { serverUrl: "https://api.supabase.com/v1" },
      tenantFields: [expect.objectContaining({ key: "projectRef", required: true })],
    });
  });
  it("offers Vercel deployment setup independently of MCP eligibility", () => {
    const app = getAppStoreDefinition("vercel")!;
    expect(app.availability?.available).toBe(true);
    expect(getAvailableConnectionMethods(app)).toMatchObject([{
      key: "rest-api-key", auth: "api_key", transport: "rest_api", riskTier: "S4",
      defaults: { serverUrl: "https://api.vercel.com" },
      tenantFields: [expect.objectContaining({ key: "teamId", required: true })],
    }]);
    expect(getAvailableConnectionMethod(app, "mcp-oauth")).toBeNull();
  });
});

describe("tool method permission review", () => {
  const audit = JSON.parse(fs.readFileSync(new URL("../../../doc/connections/tool-method-permission-reviews.json", import.meta.url), "utf8")) as {
    methods: { app: string; method: string; auth: string; policy: string; requestedScopes: string[]; providerDefaultReason?: string; supportedActions: string; evidence: string[]; reviewedAt: string }[];
  };
  const methods = APP_DEFINITIONS.flatMap((app) => app.methods
    .filter((method) => method.purpose !== "channel" && method.purpose !== "ai")
    .map((method) => ({ app, method })));
  it("requires an explicit review for every tool method, including documented scope omissions", () => {
    expect(new Set(audit.methods.map((review) => `${review.app}/${review.method}`)).size).toBe(audit.methods.length);
    expect(audit.methods).toHaveLength(methods.length);
    for (const { app, method } of methods) {
      const review = audit.methods.find((entry) => entry.app === app.slug && entry.method === method.key);
      expect(review, `${app.slug}/${method.key}`).toBeDefined();
      expect(review!.auth).toBe(method.auth);
      expect(review!.supportedActions.length).toBeGreaterThan(15);
      expect(review!.evidence.length).toBeGreaterThan(0);
      if (method.auth === "oauth") {
        expect(method.defaults?.scopesHint ?? []).toEqual(review!.requestedScopes);
        if (!review!.requestedScopes.length) {
          expect(review!.policy).toBe("provider-default");
          expect(review!.providerDefaultReason!.length).toBeGreaterThan(30);
        } else expect(review!.policy).toBe("explicit");
      }
    }
  });
  it("requests Airtable record, schema and comment writes, and Hugging Face repository/job actions", () => {
    expect(APP_DEFINITIONS.find((app) => app.slug === "airtable")!.methods[0]!.defaults!.scopesHint).toEqual([
      "data.records:read", "data.records:write", "schema.bases:read", "schema.bases:write",
      "data.recordComments:read", "data.recordComments:write", "workspacesAndBases:read",
    ]);
    expect(APP_DEFINITIONS.find((app) => app.slug === "hugging-face")!.methods[0]!.defaults!.scopesHint)
      .toEqual(["read-mcp", "read-repos", "contribute-repos", "jobs"]);
  });
});

it("validates native pool catalog entries without inventing an authentication method", () => {
  const entry = aiConnectionRouterAppDefinition("example.pool", { name: "AI connection pool", description: "Use saved connections" });
  expect(appDefinitionSchema.parse(entry)).toEqual(entry);
  expect(entry.methods).toEqual([]);
  expect(appDefinitionSchema.safeParse({ ...entry, aiConnectionRouter: undefined }).success).toBe(false);
  expect(appDefinitionSchema.safeParse({ ...entry, methods: APP_STORE_DEFINITIONS[0]!.methods }).success).toBe(false);
  expect(appDefinitionSchema.safeParse({ ...entry, categories: ["developer"] }).success).toBe(false);
});

it("limits explicit DCR registration preference to remote MCP OAuth methods with DCR ownership", () => {
  const entry = structuredClone(APP_DEFINITIONS.find((app) => app.slug === "airtable")!);
  entry.methods[0]!.oauthClientRegistration = "dcr";
  expect(appDefinitionSchema.parse(entry).methods[0]!.oauthClientRegistration).toBe("dcr");

  const customerOwned = structuredClone(entry);
  customerOwned.methods[0]!.ownershipModes = ["customer"];
  expect(appDefinitionSchema.safeParse(customerOwned).success).toBe(false);

  const apiKey = structuredClone(entry);
  apiKey.methods[0]!.auth = "api_key";
  expect(appDefinitionSchema.safeParse(apiKey).success).toBe(false);

  const nonMcp = structuredClone(entry);
  nonMcp.methods[0]!.transport = "rest_api";
  expect(appDefinitionSchema.safeParse(nonMcp).success).toBe(false);
});

it("uses Slack MCP user OAuth endpoints and includes user-scope and MCP prerequisites", () => {
  const slack = getConnectableAppDefinition("slack")!;
  const mcpOAuth = slack.methods.find((method) => method.key === "mcp-oauth")!;
  expect(mcpOAuth.defaults?.authorizationEndpoint).toBe("https://slack.com/oauth/v2_user/authorize");
  expect(mcpOAuth.defaults?.tokenEndpoint).toBe("https://slack.com/api/oauth.v2.user.access");
  expect(mcpOAuth.defaults?.scopesHint).toContain("search:read.public");
  expect(mcpOAuth.guidanceMd).toContain("User Token Scopes");
  expect(mcpOAuth.guidanceMd).toContain("Model Context Protocol");
});

describe("SpreadJam and Okara first-class remote MCP connectors", () => {
  it("registers SpreadJam with OAuth + API key methods, reviewed tools, X-Jam-Project pinning, and URL matching", () => {
    const spreadjam = getConnectableAppDefinition("spreadjam");
    expect(spreadjam).toBeDefined();
    expect(spreadjam!.name).toBe("SpreadJam");
    expect(spreadjam!.branding).toEqual({ logoUrl: "/brands/apps/spreadjam.svg" });
    expect(spreadjam!.redirectConstraints).toBe("https-or-loopback-http");
    expect(spreadjam!.agentInstructions?.id).toBe("spreadjam-default-v1");
    expect(spreadjam!.reviewedTools).toMatchObject({
      sourceUrl: "https://api.spreadjam.com/openapi.json",
      unlisted: "write",
      quarantineNewEntries: true,
    });
    expect(spreadjam!.reviewedTools?.read).toContain("get_me");
    expect(spreadjam!.reviewedTools?.read).toContain("get_analytics_overview");
    expect(spreadjam!.reviewedTools?.destructive).toEqual(
      expect.arrayContaining([
        "publish_content",
        "create_research_request",
        "create_site_change_pull_request",
        "set_billing_allocations",
        "remove_prompt",
        "revoke_api_key",
      ]),
    );
    expect(getAppDefinitionForUrl("https://api.spreadjam.com/mcp")?.slug).toBe("spreadjam");

    const oauth = spreadjam!.methods.find((method) => method.key === "mcp-oauth");
    expect(oauth).toMatchObject({
      transport: "mcp_remote",
      auth: "oauth",
      ownershipModes: ["dcr"],
      defaults: { serverUrl: "https://api.spreadjam.com/mcp" },
      riskTier: "S4",
    });
    expect(oauth!.defaults?.scopesHint).toBeUndefined();
    expect(oauth!.tenantFields).toEqual([
      expect.objectContaining({
        key: "projectId",
        advanced: true,
        transport: { location: "header", name: "X-Jam-Project" },
      }),
    ]);
    expect(recommendedDefaultsForApp(spreadjam!, "mcp-oauth")).toEqual({
      access: "all_agents",
      askFirstRiskLevels: ["write", "destructive"],
    });

    const apiKey = spreadjam!.methods.find((method) => method.key === "mcp-api-key");
    expect(apiKey).toMatchObject({
      transport: "mcp_remote",
      auth: "api_key",
      ownershipModes: ["customer"],
      defaults: { serverUrl: "https://api.spreadjam.com/mcp" },
      keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
      riskTier: "S4",
    });
    expect(apiKey!.credentialFields).toEqual([
      expect.objectContaining({ key: "authorization", placeholder: "sk_...", secret: true }),
    ]);
    expect(recommendedDefaultsForApp(spreadjam!, "mcp-api-key")).toEqual({
      access: "all_agents",
      askFirstRiskLevels: ["write", "destructive"],
    });
  });

  it("registers Okara with light/dark branding, URL matching, Ask-first write defaults, and least-privilege read/write OAuth scopes", () => {
    const okara = getConnectableAppDefinition("okara");
    expect(okara).toBeDefined();
    expect(okara!.name).toBe("Okara");
    expect(okara!.branding).toEqual({
      logoUrl: "/brands/apps/okara.svg",
      darkLogoUrl: "/brands/apps/okara-dark.svg",
    });
    expect(okara!.redirectConstraints).toBe("https-or-loopback-http");
    expect(getAppDefinitionForUrl("https://okara.ai/api/mcp")?.slug).toBe("okara");

    const oauth = okara!.methods.find((method) => method.key === "mcp-oauth");
    expect(oauth).toMatchObject({
      transport: "mcp_remote",
      auth: "oauth",
      ownershipModes: ["dcr"],
      defaults: {
        serverUrl: "https://okara.ai/api/mcp",
        scopesHint: ["mcp:read", "mcp:write"],
      },
      riskTier: "S3",
    });
    expect(oauth!.defaults?.scopesHint).not.toContain("mcp:publish");
    expect(oauth!.defaults?.scopesHint).not.toContain("mcp:spend");
    expect(recommendedDefaultsForApp(okara!, "mcp-oauth")).toEqual({
      access: "all_agents",
      askFirstRiskLevels: ["write", "destructive"],
    });
  });

  it("registers Buffer with API-key-only method, light/dark branding, reviewed tools, agent instructions, and Allowed read/write defaults", () => {
    const buffer = getConnectableAppDefinition("buffer");
    expect(buffer).toBeDefined();
    expect(buffer!.name).toBe("Buffer");
    expect(buffer!.branding).toEqual({
      logoUrl: "/brands/apps/buffer.svg",
      darkLogoUrl: "/brands/apps/buffer-dark.svg",
    });
    expect(buffer!.docsUrl).toBe("https://developers.buffer.com/guides/integrations/mcp.html");
    expect(buffer!.redirectConstraints).toBe("https-or-loopback-http");
    expect(APP_STORE_DEFINITIONS.some((app) => app.slug === "buffer")).toBe(true);
    expect(buffer!.agentInstructions).toMatchObject({
      id: "buffer-default-v1",
      version: 1,
    });
    expect(buffer!.agentInstructions!.text).toContain("get_account");
    expect(buffer!.agentInstructions!.text).toContain("saveToDraft");
    expect(buffer!.reviewedTools).toMatchObject({
      sourceUrl: "https://developers.buffer.com/guides/integrations/mcp.html",
      unlisted: "write",
      quarantineNewEntries: true,
    });
    expect(buffer!.reviewedTools?.read).toEqual(
      expect.arrayContaining([
        "get_account",
        "list_channels",
        "get_channel",
        "list_posts",
        "get_post",
        "get_aggregated_post_metrics",
        "list_ideas",
        "list_idea_groups",
        "list_post_templates",
        "get_post_template",
        "list_tags",
        "get_tag",
        "list_assets",
      ]),
    );
    expect(buffer!.reviewedTools?.write).toEqual(
      expect.arrayContaining([
        "create_post",
        "edit_post",
        "create_idea",
        "create_post_template",
        "update_post_template",
        "create_tag",
        "update_tag",
        "upload_asset",
      ]),
    );
    expect(buffer!.reviewedTools?.destructive).toEqual(
      expect.arrayContaining(["delete_post", "delete_post_template", "delete_tag"]),
    );
    expect(getAppDefinitionForUrl("https://mcp.buffer.com/mcp")?.slug).toBe("buffer");
    expect(getAppDefinitionForUrl("https://publish.buffer.com/settings/api")?.slug).toBe("buffer");
    expect(buffer!.methods.map((method) => method.key)).toEqual([
      "mcp-api-key",
    ]);
    expect(getRecommendedConnectionMethod(buffer!.methods)?.key).toBe("mcp-api-key");

    const apiKey = buffer!.methods.find((method) => method.key === "mcp-api-key");
    expect(apiKey).toMatchObject({
      transport: "mcp_remote",
      auth: "api_key",
      ownershipModes: ["customer"],
      capabilityProfile: {
        key: "write",
        label: "Read, draft, and schedule",
      },
      defaults: { serverUrl: "https://mcp.buffer.com/mcp" },
      keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
      riskTier: "S4",
    });
    expect(apiKey!.credentialFields).toEqual([
      expect.objectContaining({
        key: "authorization",
        placeholder: "Paste your Buffer API key",
        secret: true,
      }),
    ]);
    expect(recommendedDefaultsForApp(buffer!, "mcp-api-key")).toEqual({
      access: "all_agents",
      askFirstRiskLevels: [],
    });
    expect(isRetiredReconnectableConnectionMethod("buffer", "mcp-oauth")).toBe(true);
    expect(isRetiredReconnectableConnectionMethod("buffer", "managed")).toBe(false);
    expect(isRetiredReconnectableConnectionMethod("buffer", "mcp-api-key")).toBe(false);
  });

  it("registers Dreamdata with managed Cloud OAuth, own-app fallback, local DCR OAuth, reviewed tools, and agent instructions", () => {
    const dreamdata = getConnectableAppDefinition("dreamdata");
    expect(dreamdata).toBeDefined();
    expect(dreamdata!.name).toBe("Dreamdata");
    expect(dreamdata!.experimentalFeatureKey).toBeUndefined();
    expect(dreamdata!.branding).toEqual({
      logoUrl: "/brands/apps/dreamdata.png",
    });
    expect(dreamdata!.redirectConstraints).toBe("https-or-loopback-http");
    expect(dreamdata!.docsUrl).toBe("https://developer.dreamdata.io/mcp/mcp-server/");
    expect(APP_STORE_DEFINITIONS.some((app) => app.slug === "dreamdata")).toBe(true);
    expect(dreamdata!.agentInstructions).toMatchObject({
      id: "dreamdata-default-v1",
      version: 1,
    });
    expect(dreamdata!.agentInstructions!.text).toContain("list_my_accounts");
    expect(dreamdata!.agentInstructions!.text).toContain("get_account_currency");
    expect(dreamdata!.agentInstructions!.text).toContain("save_audience");
    expect(dreamdata!.reviewedTools).toMatchObject({
      sourceUrl: "https://developer.dreamdata.io/mcp/mcp-server/",
      unlisted: "write",
      quarantineNewEntries: true,
    });
    expect(dreamdata!.reviewedTools?.read).toHaveLength(24);
    expect(dreamdata!.reviewedTools?.read).toEqual(
      expect.arrayContaining([
        "list_saved_reports",
        "run_saved_report",
        "run_saved_report_for_date_range",
        "list_report_metric_drilldown_entities",
        "get_account_currency",
        "list_my_accounts",
        "run_audience_query",
        "list_audiences",
        "get_audience_definition",
        "search_companies",
        "get_company_journey",
        "list_company_journey_stages",
        "report_builder_start",
        "report_builder_run_config",
      ]),
    );
    expect(dreamdata!.reviewedTools?.write).toEqual([
      "save_audience",
      "report_builder_save_report",
      "create_dashboard",
    ]);
    expect(dreamdata!.reviewedTools?.destructive).toEqual([]);
    expect(getAppDefinitionForUrl("https://mcp.dreamdata.io/mcp")?.slug).toBe("dreamdata");
    expect(getAppDefinitionForUrl("https://app.dreamdata.io/paperclip_ing/home")?.slug).toBe("dreamdata");

    expect(dreamdata!.methods.map((method) => method.key)).toEqual([
      "managed",
      "mcp-oauth",
    ]);
    expect(getRecommendedConnectionMethod(dreamdata!.methods)?.key).toBe("managed");
    expect(
      getRecommendedConnectionMethod(
        dreamdata!.methods.filter((method) => method.key !== "managed"),
      )?.key,
    ).toBe("mcp-oauth");

    const managed = dreamdata!.methods.find((method) => method.key === "managed");
    expect(managed).toMatchObject({
      transport: "mcp_remote",
      auth: "oauth",
      ownershipModes: ["platform_shared"],
      oauthStrategy: "paperclip_cloud_connector",
      connectorProfile: "dreamdata.mcp",
      defaults: {
        serverUrl: "https://mcp.dreamdata.io/mcp",
        scopesHint: ["read", "reports:write", "audiences:write", "dashboards:write"],
      },
      riskTier: "S3",
    });
    expect(managed!.defaults?.scopesHint).not.toContain("configuration:write");
    expect(managed!.defaults?.scopesHint).not.toContain("configuration:delete");
    expect(managed!.defaults?.scopesHint).not.toContain("activation:write");
    expect(recommendedDefaultsForApp(dreamdata!, "managed")).toEqual({
      access: "all_agents",
      askFirstRiskLevels: [],
    });

    const localOAuth = dreamdata!.methods.find((method) => method.key === "mcp-oauth");
    expect(localOAuth).toMatchObject({
      transport: "mcp_remote",
      auth: "oauth",
      ownershipModes: ["dcr", "customer"],
      oauthClientRegistration: "dcr",
      defaults: {
        serverUrl: "https://mcp.dreamdata.io/mcp",
        discoveryUrl: "https://mcp.dreamdata.io/.well-known/oauth-protected-resource/mcp",
        tokenEndpoint: "https://authenticate.dreamdata.io/oauth/2.1/token",
        scopesHint: ["read", "reports:write", "audiences:write", "dashboards:write"],
      },
      riskTier: "S3",
    });
  });

  it("classifies managed connector methods and resolves availability-filtered fallbacks", () => {
    const buffer = getConnectableAppDefinition("buffer")!;
    const dreamdata = getConnectableAppDefinition("dreamdata")!;
    const github = getConnectableAppDefinition("github")!;
    const asana = getConnectableAppDefinition("asana")!;

    expect(connectionMethodUsesManagedConnector(github.methods.find((m) => m.key === "managed"))).toBe(true);
    expect(connectionMethodUsesManagedConnector(asana.methods.find((m) => m.key === "mcp-own-oauth"))).toBe(false);
    expect(connectionMethodUsesManagedConnector(buffer.methods.find((m) => m.key === "mcp-api-key"))).toBe(false);
    expect(connectionMethodUsesManagedConnector(dreamdata.methods.find((m) => m.key === "managed"))).toBe(true);
    expect(connectionMethodUsesManagedConnector(dreamdata.methods.find((m) => m.key === "mcp-oauth"))).toBe(false);

    expect(getManagedConnectorFallbackMethod(asana)?.key).toBe("mcp-own-oauth");
    expect(getManagedConnectorFallbackMethod(buffer)?.key).toBe("mcp-api-key");
    // Dreamdata's combined mcp-oauth method supports automatic DCR + customer credentials under Advanced,
    // so when managed dreamdata.mcp is withheld it falls back directly to mcp-oauth rather than a manual-only fallback card.
    expect(getManagedConnectorFallbackMethod(dreamdata)).toBeNull();
    expect(getManagedConnectorFallbackMethod(github)?.key).toBe("mcp-key");

    expect(
      getManagedConnectorFallbackMethod({
        ...buffer,
        ownershipAvailability: {
          ...DEFAULT_OWNERSHIP_AVAILABILITY,
          customer: false,
        },
      }),
    ).toBeNull();
    expect(
      getManagedConnectorFallbackMethod({
        ...github,
        ownershipAvailability: {
          ...DEFAULT_OWNERSHIP_AVAILABILITY,
          customer: false,
        },
      }),
    ).toBeNull();
  });
});

it("exposes Trello in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "trello");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/trello.svg");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Customer.io in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "customer-io");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/customer-io.svg");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Figma in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "figma");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/figma.svg");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes HubSpot in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "hubspot");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/hubspot.svg");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Dropbox in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "dropbox");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/dropbox.svg");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Attio in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "attio");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/attio.svg");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Canva in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "canva");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/canva.png");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Otter.ai in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "otter-ai");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/otter-ai.png");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Apollo in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "apollo");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/apollo.svg");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Clay in the app store with DCR MCP OAuth, reviewed tools, and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "clay");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/clay.png");
  expect(app!.redirectConstraints).toBe("https-or-loopback-http");
  expect(app!.agentInstructions?.id).toBe("clay-default-v1");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toContain("get-current-workspace");
  expect(app!.reviewedTools?.write).toContain("run_subroutine");
  expect(getAppDefinitionForUrl("https://api.clay.com/v3/mcp")?.slug).toBe("clay");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    oauthClientRegistration: "dcr",
    ownershipModes: ["dcr"],
    grantKinds: ["user"],
    defaults: {
      serverUrl: "https://api.clay.com/v3/mcp",
      scopesHint: ["mcp"],
    },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Lusha in the app store with x-api-key primary, OAuth DCR secondary, reviewed tools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "lusha");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/lusha.png");
  expect(app!.agentInstructions?.id).toBe("lusha-default-v1");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toContain("account_usage");
  expect(app!.reviewedTools?.write).toContain("contacts_search");
  expect(app!.reviewedTools?.destructive).toContain("table_delete");
  expect(app!.methods[0]?.key).toBe("mcp-api-key");
  expect(app!.methods[0]?.keyPlacement).toEqual({
    location: "header",
    name: "x-api-key",
    prefix: "",
  });
  const oauthMethod = app!.methods.find((method) => method.key === "mcp-oauth");
  expect(oauthMethod?.oauthClientRegistration).toBe("dcr");
  expect(recommendedDefaultsForApp(app!, "mcp-api-key")).toEqual({
    access: "all_agents",
    askFirstRiskLevels: [],
  });
});

it("exposes Brevo in the app store with OAuth DCR primary, MCP key fallback, and Allowed read/write defaults", () => {
  const app = getAppStoreDefinition("brevo");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/brevo.svg");
  expect(app!.redirectConstraints).toBe("https-or-loopback-http");
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.agentInstructions).toMatchObject({
    id: "brevo-default-v1",
    version: 1,
  });
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-oauth", "mcp-api-key"]);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr"],
    grantKinds: ["user"],
    defaults: { serverUrl: "https://mcp.brevo.com/v1/brevo/mcp", scopesHint: ["all"] },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Copper in the app store with Allowed read/write defaults and reviewedTools", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "copper");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/copper.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.copper.com/developer_api/v1" },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Hunter in the app store with hosted MCP API key + OAuth DCR, reviewed tools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "hunter");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/hunter.png");
  expect(app!.methods.map((method) => method.key)).toEqual(["mcp-api-key", "mcp-oauth"]);
  expect(app!.methods[0]?.auth).toBe("api_key");
  expect(app!.methods[0]?.keyPlacement).toEqual({ location: "header", name: "Authorization", prefix: "Bearer " });
  expect(app!.methods[1]?.oauthClientRegistration).toBe("dcr");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toHaveLength(44);
  expect(app!.reviewedTools?.write).toHaveLength(32);
  expect(app!.reviewedTools?.destructive).toHaveLength(37);
  expect(app!.reviewedTools?.read).toEqual(expect.arrayContaining(["Get-Account-Details", "Get-Usage", "Email-Count", "List-Leads-Lists"]));
  expect(app!.reviewedTools?.write).toEqual(expect.arrayContaining(["Domain-Search", "Email-Finder", "Create-Lead-If-Missing"]));
  expect(app!.reviewedTools?.destructive).toEqual(expect.arrayContaining(["Delete-Lead", "Bulk-Delete-Leads", "Start-Sequence", "Create-API-Key"]));
  expect(app!.agentInstructions?.id).toBe("hunter-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes PandaDoc in the app store with API-key REST method and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "pandadoc");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/pandadoc.png");
  expect(app!.methods.map((method) => method.key)).toEqual(["rest-api-key"]);
  expect(app!.methods[0]?.auth).toBe("api_key");
  expect(app!.methods[0]?.keyPlacement).toEqual({ location: "header", name: "Authorization", prefix: "API-Key " });
  expect(app!.agentInstructions?.id).toBe("pandadoc-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Twenty in the app store with hosted MCP API-key method, quarantine, and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "twenty");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/twenty.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(33);
  expect(app!.reviewedTools?.write).toHaveLength(57);
  expect(app!.reviewedTools?.destructive).toHaveLength(16);
  expect(app!.agentInstructions?.id).toBe("twenty-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Instantly in the app store with Allowed read/write defaults and reviewedTools", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "instantly");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/instantly.png");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(154);
  expect(app!.reviewedTools?.write).toHaveLength(116);
  expect(app!.reviewedTools?.destructive).toHaveLength(34);
  expect(app!.methods.length).toBe(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-api-key",
    transport: "mcp_remote",
    auth: "api_key",
    defaults: { serverUrl: "https://mcp.instantly.ai/mcp" },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Smartlead in the app store with hosted MCP API-key method, quarantine, and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "smartlead");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/smartlead.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(144);
  expect(app!.reviewedTools?.write).toHaveLength(14);
  expect(app!.reviewedTools?.destructive).toHaveLength(67);
  expect(app!.agentInstructions?.id).toBe("smartlead-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Folk in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "folk");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/folk.png");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/folk-dark.png");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.methods.length).toBe(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.folk.app/v1" },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Amplitude in the app store with OAuth DCR, reviewed MCP tools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "amplitude");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/amplitude.png");
  expect(app!.agentInstructions?.id).toBe("amplitude-default-v1");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toContain("get_amplitude_context");
  expect(app!.reviewedTools?.read).toContain("query_amplitude_data");
  expect(app!.reviewedTools?.write).toContain("use_amplitude_cohorts");
  expect(app!.reviewedTools?.destructive).toContain("manage_amp_events");
  const oauthMethod = app!.methods.find((method) => method.key === "mcp-oauth");
  expect(oauthMethod).toBeDefined();
  expect(oauthMethod?.transport).toBe("mcp_remote");
  expect(oauthMethod?.auth).toBe("oauth");
  expect(oauthMethod?.oauthClientRegistration).toBe("dcr");
  expect(oauthMethod?.defaults?.serverUrl).toBe("https://mcp.amplitude.com/mcp");
  expect(oauthMethod?.defaults?.scopesHint).toEqual(["all:read", "all:write", "offline_access"]);
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({
    access: "all_agents",
    askFirstRiskLevels: [],
  });
});

it("exposes Mailchimp in the app store as a reviewed REST adapter with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "mailchimp");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/mailchimp.png");
  expect(app!.agentInstructions?.id).toBe("mailchimp-default-v1");
  expect(getAppDefinitionForUrl("https://us5.api.mailchimp.com/3.0/lists")?.slug).toBe("mailchimp");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.mailchimp.com/3.0" },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Typeform in the app store with reviewed REST adapter, dark logo, and Allowed read/write defaults", () => {
  const app = getAppStoreDefinition("typeform");
  expect(app).toBeDefined();
  expect(app!.branding).toMatchObject({
    logoUrl: "/brands/apps/typeform.svg",
    darkLogoUrl: "/brands/apps/typeform-dark.svg",
  });
  expect(app!.agentInstructions).toMatchObject({
    id: "typeform-default-v1",
    version: 1,
  });
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.typeform.com" },
    consoleLinks: {
      keys: "https://admin.typeform.com/user/tokens",
      docs: "https://www.typeform.com/developers/",
    },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Framer in the app store with OAuth DCR, reviewedTools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "framer");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/framer.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/framer-dark.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    oauthClientRegistration: "dcr",
    defaults: {
      serverUrl: "https://mcp.framer.com/mcp",
      scopesHint: ["mcp:project"],
    },
  });
  expect(app!.agentInstructions?.id).toBe("framer-default-v1");
  expect(app!.reviewedTools).toMatchObject({
    unlisted: "write",
    quarantineNewEntries: true,
  });
  expect(app!.reviewedTools?.read).toEqual(["list_projects", "list_workspaces", "open_project", "read_docs", "view_image"]);
  expect(app!.reviewedTools?.write).toEqual(["create_project", "create_upload_url", "submit_feedback"]);
  expect(app!.reviewedTools?.destructive).toEqual(["exec"]);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes SurveyMonkey in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "survey-monkey");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/survey-monkey.png");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes MailerLite in the app store with REST API key auth, agent instructions, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "mailerlite");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/mailerlite.png");
  expect(app!.methods.map((method) => method.key)).toEqual(["rest-api-key"]);
  expect(app!.methods[0]?.auth).toBe("api_key");
  expect(app!.methods[0]?.keyPlacement).toEqual({ location: "header", name: "Authorization", prefix: "Bearer " });
  expect(app!.agentInstructions?.id).toBe("mailerlite-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Jotform in the app store with API-key REST method and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "jotform");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/jotform.png");
  expect(app!.methods.map((method) => method.key)).toEqual(["rest-api-key"]);
  expect(app!.methods[0]?.auth).toBe("api_key");
  expect(app!.methods[0]?.keyPlacement).toEqual({ location: "header", name: "APIKEY", prefix: "" });
  expect(app!.agentInstructions?.id).toBe("jotform-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Tally in the app store with 35 reviewed MCP tools, Bearer API key + OAuth DCR, light/dark PNG, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "tally");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/tally.png");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/tally-dark.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-api-key", "mcp-oauth"]);
  expect(app!.methods[1]!.oauthClientRegistration).toBe("dcr");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(11);
  expect(app!.reviewedTools?.write).toHaveLength(18);
  expect(app!.reviewedTools?.destructive).toHaveLength(6);
  expect(app!.reviewedTools?.read).toEqual(expect.arrayContaining([
    "list_workspaces",
    "list_forms",
    "load_form",
    "fetch_submissions",
  ]));
  expect(app!.reviewedTools?.write).toEqual(expect.arrayContaining([
    "create_new_form",
    "create_blocks",
    "publish_form",
    "create_webhook",
  ]));
  expect(app!.reviewedTools?.destructive).toEqual(expect.arrayContaining([
    "delete_forms",
    "delete_submissions",
    "delete_webhook",
    "remove_blocks",
  ]));
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(recommendedDefaultsForApp(app!, "mcp-api-key")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Kit in the app store with API-key REST method and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "kit");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/kit.png");
  expect(app!.methods.map((method) => method.key)).toEqual(["rest-api-key"]);
  expect(app!.methods[0]?.auth).toBe("api_key");
  expect(app!.methods[0]?.keyPlacement).toEqual({ location: "header", name: "X-Kit-Api-Key", prefix: "" });
  expect(app!.agentInstructions?.id).toBe("kit-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Plausible in the app store with Allowed read defaults and reviewed tools", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "plausible");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/plausible.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.reviewedTools).toEqual({
    reviewedAt: "2026-12-13",
    quarantineNewEntries: true,
    read: [
      "plausible_get_realtime_visitors",
      "plausible_get_aggregate",
      "plausible_get_timeseries",
      "plausible_get_breakdown",
    ],
    write: [],
    destructive: [],
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Granola in the app store with OAuth DCR, dark logo, and Allowed read/write defaults", () => {
  const app = getAppStoreDefinition("granola");
  expect(app).toBeDefined();
  expect(app!.branding).toMatchObject({
    logoUrl: "/brands/apps/granola.svg",
    darkLogoUrl: "/brands/apps/granola-dark.svg",
  });
  expect(app!.redirectConstraints).toBe("https-or-loopback-http");
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.agentInstructions).toMatchObject({
    id: "granola-default-v1",
    version: 1,
  });
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr"],
    grantKinds: ["user"],
    defaults: {
      serverUrl: "https://mcp.granola.ai/mcp",
      scopesHint: ["mcp"],
    },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Dovetail in the app store with light/dark branding, reviewed MCP tools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "dovetail");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/dovetail.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/dovetail-dark.svg");
  expect(app!.agentInstructions?.id).toBe("dovetail-default-v1");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toContain("get_dovetail_projects");
  expect(app!.reviewedTools?.read).toContain("search_workspace");
  expect(app!.reviewedTools?.write).toContain("create_doc");
  const apiKeyMethod = app!.methods.find((m) => m.key === "mcp-api-key");
  expect(apiKeyMethod).toBeDefined();
  expect(apiKeyMethod?.transport).toBe("mcp_remote");
  expect(apiKeyMethod?.auth).toBe("api_key");
  expect(apiKeyMethod?.defaults?.serverUrl).toBe("https://dovetail.com/api/mcp");
  expect(apiKeyMethod?.keyPlacement).toEqual({
    location: "header",
    name: "Authorization",
    prefix: "Bearer ",
  });
  expect(recommendedDefaultsForApp(app!, "mcp-api-key")).toEqual({
    access: "all_agents",
    askFirstRiskLevels: [],
  });
});

it("exposes Canny in the app store with rest_api method, agent instructions, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "canny");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/canny.svg");
  expect(app!.agentInstructions?.id).toBe("canny-default-v1");
  const restMethod = app!.methods.find((method) => method.key === "rest-api-key");
  expect(restMethod).toBeDefined();
  expect(restMethod?.transport).toBe("rest_api");
  expect(restMethod?.auth).toBe("api_key");
  expect(restMethod?.defaults?.serverUrl).toBe("https://canny.io/api/v1");
  expect(recommendedDefaultsForApp(app!, "rest-api-key")).toEqual({
    access: "all_agents",
    askFirstRiskLevels: [],
  });
});

it("exposes Shortcut in the app store with API token default, OAuth DCR, reviewed tools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "shortcut");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/shortcut.svg");
  expect(app!.redirectConstraints).toBe("https-or-loopback-http");
  expect(app!.agentInstructions?.id).toBe("shortcut-default-v1");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toContain("get_whoami");
  expect(app!.reviewedTools?.write).toContain("create_story");
  expect(app!.reviewedTools?.destructive).toContain("delete_epic");
  expect(getAppDefinitionForUrl("https://mcp.shortcut.com/mcp")?.slug).toBe("shortcut");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-api-key", "mcp-oauth"]);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-api-key",
    transport: "mcp_remote",
    auth: "api_key",
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
    defaults: { serverUrl: "https://mcp.shortcut.com/mcp" },
  });
  expect(app!.methods[1]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr"],
    defaults: {
      serverUrl: "https://mcp.shortcut.com/mcp",
      scopesHint: ["read", "write", "story-write", "comment-write"],
    },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Basecamp in the app store with light/dark branding, OAuth DCR, reviewed MCP tools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "basecamp");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/basecamp.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/basecamp-dark.svg");
  expect(app!.agentInstructions?.id).toBe("basecamp-default-v1");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toContain("get_account");
  expect(app!.reviewedTools?.write).toContain("create_campfire_line");
  expect(app!.reviewedTools?.destructive).toContain("archive_project");
  const oauthMethod = app!.methods.find((method) => method.key === "mcp-oauth");
  expect(oauthMethod?.transport).toBe("mcp_remote");
  expect(oauthMethod?.auth).toBe("oauth");
  expect(oauthMethod?.oauthClientRegistration).toBe("dcr");
  expect(oauthMethod?.defaults?.serverUrl).toBe("https://mcp.basecamp.com/mcp");
  expect(oauthMethod?.defaults?.scopesHint).toEqual(["mcp", "full", "offline_access"]);
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({
    access: "all_agents",
    askFirstRiskLevels: [],
  });
});

it("exposes Slite in the app store with API key default, OAuth DCR, reviewed tools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "slite");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/slite.png");
  expect(app!.redirectConstraints).toBe("https-or-loopback-http");
  expect(app!.agentInstructions?.id).toBe("slite-default-v1");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toContain("search-notes");
  expect(app!.reviewedTools?.write).toContain("create-note");
  expect(app!.reviewedTools?.destructive).toContain("archive-note");
  expect(getAppDefinitionForUrl("https://api.slite.com/mcp")?.slug).toBe("slite");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-api-key", "mcp-oauth"]);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-api-key",
    transport: "mcp_remote",
    auth: "api_key",
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
    defaults: { serverUrl: "https://api.slite.com/mcp" },
  });
  expect(app!.methods[1]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr"],
    defaults: {
      serverUrl: "https://api.slite.com/mcp",
      scopesHint: ["openid", "email", "mcp:read", "mcp:write", "offline_access"],
    },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Cal.com in the app store with 99 reviewed MCP tools and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "cal-com");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/cal-com.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/cal-com-dark.svg");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-oauth"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(54);
  expect(app!.reviewedTools?.write).toHaveLength(36);
  expect(app!.reviewedTools?.destructive).toHaveLength(9);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Retool in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "retool");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/retool.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    oauthClientRegistration: "dcr",
    defaults: {
      serverUrl: "https://mcp.retool.com/mcp",
      scopesHint: ["mcp:read", "mcp:write", "mcp:admin"],
    },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.reviewedTools?.read).toHaveLength(36);
  expect(app!.reviewedTools?.write).toHaveLength(18);
  expect(app!.reviewedTools?.destructive).toHaveLength(6);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Plain in the app store with 427 reviewed MCP tools, DCR, and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "plain");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/plain.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-oauth"]);
  expect(app!.methods[0]!.oauthClientRegistration).toBe("dcr");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(215);
  expect(app!.reviewedTools?.write).toHaveLength(51);
  expect(app!.reviewedTools?.destructive).toHaveLength(161);
  expect(app!.reviewedTools?.read).toEqual(expect.arrayContaining([
    "myPermissions",
    "myUserAccount",
    "accounts",
  ]));
  expect(app!.reviewedTools?.write).toEqual(expect.arrayContaining([
    "createThread",
    "addLabels",
    "addAdditionalAssignees",
  ]));
  expect(app!.reviewedTools?.destructive).toEqual(expect.arrayContaining([
    "replyToThread",
    "lockThread",
    "markThreadAsDone",
    "deleteWorkflow",
  ]));
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes ChartMogul REST API v1 in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "chartmogul");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/chartmogul.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.chartmogul.com/v1" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toHaveLength(6);
  expect(app!.reviewedTools?.write).toHaveLength(2);
  expect(app!.agentInstructions?.id).toBe("chartmogul-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Datadog in the app store as a reviewed REST adapter with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "datadog");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/datadog.png");
  expect(app!.agentInstructions?.id).toBe("datadog-default-v1");
  expect(getAppDefinitionForUrl("https://api.datadoghq.com/api/v1/dashboard")?.slug).toBe("datadog");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.datadoghq.com" },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Grafana in the app store with stack tenant field, rest_api method, agent instructions, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "grafana");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/grafana.svg");
  expect(app!.agentInstructions?.id).toBe("grafana-default-v1");
  const restMethod = app!.methods.find((method) => method.key === "rest-api-key");
  expect(restMethod?.transport).toBe("rest_api");
  expect(restMethod?.auth).toBe("api_key");
  expect(restMethod?.defaults?.serverUrlTemplate).toBe("https://{stack}.grafana.net/api");
  expect(restMethod?.tenantFields?.some((f) => f.key === "stack")).toBe(true);
  expect(recommendedDefaultsForApp(app!, "rest-api-key")).toEqual({
    access: "all_agents",
    askFirstRiskLevels: [],
  });
});

it("exposes New Relic in the app store with rest_api NerdGraph method, agent instructions, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "new-relic");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/new-relic.png");
  expect(app!.agentInstructions?.id).toBe("new-relic-default-v1");
  const restMethod = app!.methods.find((method) => method.key === "rest-api-key");
  expect(restMethod?.transport).toBe("rest_api");
  expect(restMethod?.auth).toBe("api_key");
  expect(restMethod?.defaults?.serverUrl).toBe("https://api.newrelic.com/graphql");
  expect(recommendedDefaultsForApp(app!, "rest-api-key")).toEqual({
    access: "all_agents",
    askFirstRiskLevels: [],
  });
});

it("exposes LaunchDarkly in the app store with OAuth DCR, reviewedTools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "launch-darkly");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/launch-darkly.png");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/launch-darkly-dark.png");
  expect(app!.agentInstructions?.id).toBe("launch-darkly-default-v1");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    oauthClientRegistration: "dcr",
    defaults: { serverUrl: "https://mcp.launchdarkly.com/mcp" },
  });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read?.length).toBe(83);
  expect(app!.reviewedTools?.write?.length).toBe(30);
  expect(app!.reviewedTools?.destructive?.length).toBe(59);
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Statsig in the app store with reviewed Console REST tools and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "statsig");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/statsig.svg");
  expect(app!.agentInstructions?.id).toBe("statsig-default-v1");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    keyPlacement: {
      location: "header",
      name: "Authorization",
      prefix: "Bearer ",
    },
    defaults: {
      serverUrl: "https://statsigapi.net/console/v1",
    },
  });
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(6);
  expect(app!.reviewedTools?.write).toHaveLength(2);
  expect(app!.reviewedTools?.destructive).toHaveLength(0);
  expect(app!.reviewedTools?.read).toEqual(
    expect.arrayContaining([
      "statsig_list_gates",
      "statsig_get_gate",
      "statsig_list_experiments",
      "statsig_get_experiment",
      "statsig_list_dynamic_configs",
      "statsig_list_segments",
    ]),
  );
  expect(app!.reviewedTools?.write).toEqual(
    expect.arrayContaining([
      "statsig_create_gate",
      "statsig_update_gate",
    ]),
  );
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Better Stack in the app store with API-key REST method and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "better-stack");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/better-stack.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/better-stack-dark.svg");
  expect(app!.methods.map((method) => method.key)).toEqual(["rest-api-key"]);
  expect(app!.methods[0]?.auth).toBe("api_key");
  expect(app!.methods[0]?.keyPlacement).toEqual({ location: "header", name: "Authorization", prefix: "Bearer " });
  expect(app!.agentInstructions?.id).toBe("better-stack-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Rootly in the app store with OAuth DCR, reviewed tools, and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "rootly");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/rootly.svg");
  expect(app!.agentInstructions?.id).toBe("rootly-default-v1");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    oauthClientRegistration: "dcr",
    defaults: {
      serverUrl: "https://mcp.rootly.com/mcp",
    },
  });
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(155);
  expect(app!.reviewedTools?.write).toHaveLength(60);
  expect(app!.reviewedTools?.destructive).toHaveLength(62);
  expect(app!.reviewedTools?.read).toEqual(
    expect.arrayContaining([
      "get_current_user",
      "list_incidents",
      "collect_incidents",
      "get_incident",
      "get_alert",
    ]),
  );
  expect(app!.reviewedTools?.write).toEqual(
    expect.arrayContaining([
      "attach_alert",
      "create_alert",
      "create_ai_automation",
      "create_catalog",
    ]),
  );
  expect(app!.reviewedTools?.destructive).toEqual(
    expect.arrayContaining([
      "acknowledge_alert",
      "resolve_alert",
      "cancel_investigation",
      "update_alert",
    ]),
  );
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Honeycomb in the app store with OAuth DCR MCP, reviewed tools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "honeycomb");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/honeycomb.png");
  expect(app!.methods.map((method) => method.key)).toEqual(["mcp-oauth"]);
  expect(app!.methods[0]?.oauthClientRegistration).toBe("dcr");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toHaveLength(27);
  expect(app!.reviewedTools?.write).toHaveLength(4);
  expect(app!.reviewedTools?.destructive).toHaveLength(1);
  expect(app!.reviewedTools?.read).toEqual(expect.arrayContaining(["get_workspace_context", "get_environment", "run_query", "list_boards"]));
  expect(app!.reviewedTools?.write).toEqual(expect.arrayContaining(["feedback", "goal_agent_invoke", "investigation", "record_onboarding_state"]));
  expect(app!.reviewedTools?.destructive).toEqual(["canvas"]);
  expect(app!.agentInstructions?.id).toBe("honeycomb-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Buildkite in the app store with API-token primary, OAuth DCR fallback, and Allowed read/write defaults", () => {
  const app = getAppStoreDefinition("buildkite");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/buildkite.svg");
  expect(app!.redirectConstraints).toBe("https-or-loopback-http");
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.agentInstructions).toMatchObject({
    id: "buildkite-default-v1",
    version: 1,
  });
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-api-key", "mcp-oauth"]);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-api-key",
    transport: "mcp_remote",
    auth: "api_key",
    defaults: { serverUrl: "https://mcp.buildkite.com/direct" },
  });
  expect(app!.methods[1]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr"],
    defaults: { serverUrl: "https://mcp.buildkite.com/mcp", scopesHint: ["read", "write"] },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Render in the app store with light/dark branding, Bearer MCP API key, reviewed tools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "render");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/render.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/render-dark.svg");
  expect(app!.agentInstructions?.id).toBe("render-default-v1");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toContain("list_workspaces");
  expect(app!.reviewedTools?.write).toContain("trigger_deploy");
  expect(app!.reviewedTools?.destructive).toContain("suspend_service");
  expect(getAppDefinitionForUrl("https://mcp.render.com/mcp")?.slug).toBe("render");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-api-key",
    transport: "mcp_remote",
    auth: "api_key",
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
    defaults: { serverUrl: "https://mcp.render.com/mcp", mcpSessionRequired: true },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Convex in the app store with deployment scoping, agent instructions, and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "convex");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/convex.png");
  expect(app!.agentInstructions?.id).toBe("convex-default-v1");
  expect(app!.methods[0]?.transport).toBe("rest_api");
  expect(app!.methods[0]?.defaults?.serverUrlTemplate).toBe("https://{deployment}.convex.cloud");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes WorkOS in the app store with reviewed REST adapter and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "workos");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/workos.png");
  expect(app!.agentInstructions?.id).toBe("workos-default-v1");
  expect(getAppDefinitionForUrl("https://api.workos.com/organizations")?.slug).toBe("workos");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.workos.com" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Prisma in the app store with OAuth DCR, light/dark branding, 53 reviewed tools, and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "prisma");
  expect(app).toBeDefined();
  expect(app!.branding).toEqual({
    logoUrl: "/brands/apps/prisma.svg",
    darkLogoUrl: "/brands/apps/prisma-dark.svg",
  });
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    auth: "oauth",
    oauthClientRegistration: "dcr",
    transport: "mcp_remote",
    ownershipModes: ["dcr"],
    defaults: {
      serverUrl: "https://mcp.prisma.io/mcp",
      scopesHint: ["workspace:admin", "offline_access"],
    },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toHaveLength(25);
  expect(app!.reviewedTools?.read).toEqual(
    expect.arrayContaining(["list_prisma_projects", "list_prisma_postgres_databases", "introspect_database_schema"]),
  );
  expect(app!.reviewedTools?.write).toHaveLength(12);
  expect(app!.reviewedTools?.write).toEqual(
    expect.arrayContaining(["create_prisma_project", "create_prisma_postgres_database"]),
  );
  expect(app!.reviewedTools?.destructive).toHaveLength(16);
  expect(app!.reviewedTools?.destructive).toEqual(
    expect.arrayContaining(["execute_sql_query", "delete_prisma_postgres_database"]),
  );
  expect(app!.agentInstructions?.id).toBe("prisma-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
});

it("exposes Clerk in the app store with Allowed read/write defaults and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "clerk");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/clerk.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.clerk.com/v1" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(app!.agentInstructions?.id).toBe("clerk-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Auth0 in the app store with Allowed read/write defaults, reviewedTools, and agentInstructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "auth0");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/auth0.png");
  expect(app!.methods.map((method) => method.key)).toEqual(["api-key"]);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(app!.reviewedTools).toMatchObject({
    read: ["auth0_list_users", "auth0_get_user", "auth0_list_roles", "auth0_list_clients", "auth0_list_logs"],
    write: ["auth0_update_user", "auth0_create_role"],
    destructive: [],
    unlisted: "write",
    quarantineNewEntries: true,
  });
  expect(app!.agentInstructions?.id).toBe("auth0-default-v1");
});

it("exposes Pinecone in the app store with reviewed REST adapter and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "pinecone");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/pinecone.png");
  expect(app!.agentInstructions?.id).toBe("pinecone-default-v1");
  expect(getAppDefinitionForUrl("https://api.pinecone.io/indexes")?.slug).toBe("pinecone");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.pinecone.io" },
    keyPlacement: { location: "header", name: "Api-Key" },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Algolia in the app store with OAuth DCR, reviewedTools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "algolia");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/algolia.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/algolia-dark.svg");
  expect(app!.agentInstructions?.id).toBe("algolia-default-v1");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    oauthClientRegistration: "dcr",
    defaults: { serverUrl: "https://mcp.algolia.com/mcp", scopesHint: ["public"] },
  });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toEqual(["algolia_call_read_tool", "algolia_describe_tool", "algolia_discover_tools"]);
  expect(app!.reviewedTools?.write).toEqual([]);
  expect(app!.reviewedTools?.destructive).toEqual([]);
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Upstash in the app store with 78 reviewed MCP tools, DCR, light/dark SVG, and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "upstash");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/upstash.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/upstash-dark.svg");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-oauth"]);
  expect(app!.methods[0]!.oauthClientRegistration).toBe("dcr");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(28);
  expect(app!.reviewedTools?.write).toHaveLength(9);
  expect(app!.reviewedTools?.destructive).toHaveLength(41);
  expect(app!.reviewedTools?.read).toEqual(expect.arrayContaining([
    "redis_list_databases",
    "redis_get_database",
    "redis_get_stats",
    "index_list",
    "qstash_list_users",
  ]));
  expect(app!.reviewedTools?.write).toEqual(expect.arrayContaining([
    "redis_create_database",
    "redis_create_backup",
    "qstash_publish_message",
    "index_create",
  ]));
  expect(app!.reviewedTools?.destructive).toEqual(expect.arrayContaining([
    "redis_delete_database",
    "redis_run_command",
    "redis_reset_credentials",
    "index_delete",
    "box_exec",
  ]));
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Replicate in the app store with API-key REST method and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "replicate");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/replicate.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/replicate-dark.svg");
  expect(app!.methods.map((method) => method.key)).toEqual(["rest-api-key"]);
  expect(app!.methods[0]?.auth).toBe("api_key");
  expect(app!.methods[0]?.keyPlacement).toEqual({ location: "header", name: "Authorization", prefix: "Bearer " });
  expect(app!.agentInstructions?.id).toBe("replicate-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Deepgram in the app store with reviewed REST adapter and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "deepgram");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/deepgram.svg");
  expect(app!.agentInstructions?.id).toBe("deepgram-default-v1");
  expect(getAppDefinitionForUrl("https://api.deepgram.com/v1/projects")?.slug).toBe("deepgram");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.deepgram.com/v1" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Token " },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Axiom in the app store with OAuth DCR, light/dark branding, 48 reviewed tools, and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "axiom");
  expect(app).toBeDefined();
  expect(app!.branding).toEqual({
    logoUrl: "/brands/apps/axiom.svg",
    darkLogoUrl: "/brands/apps/axiom-dark.svg",
  });
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    auth: "oauth",
    oauthClientRegistration: "dcr",
    transport: "mcp_remote",
    ownershipModes: ["dcr"],
    defaults: {
      serverUrl: "https://mcp.axiom.co/mcp",
      scopesHint: ["openid", "profile", "email", "offline_access"],
    },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toHaveLength(29);
  expect(app!.reviewedTools?.read).toEqual(expect.arrayContaining(["listOrganizations", "listDatasets", "getDatasetFields", "checkMonitors"]));
  expect(app!.reviewedTools?.write).toHaveLength(7);
  expect(app!.reviewedTools?.write).toEqual(expect.arrayContaining(["queryDataset", "queryMetrics", "createMonitor"]));
  expect(app!.reviewedTools?.destructive).toHaveLength(12);
  expect(app!.reviewedTools?.destructive).toEqual(expect.arrayContaining(["deleteMonitor", "deleteDashboard", "replaceDashboard"]));
  expect(app!.agentInstructions?.id).toBe("axiom-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
});

it("exposes Mintlify in the app store with OAuth DCR, reviewed tools, and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "mintlify");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/mintlify.svg");
  expect(app!.agentInstructions?.id).toBe("mintlify-default-v1");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    oauthClientRegistration: "dcr",
    defaults: {
      serverUrl: "https://mcp.mintlify.com/mcp",
    },
  });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toHaveLength(19);
  expect(app!.reviewedTools?.write).toHaveLength(11);
  expect(app!.reviewedTools?.destructive).toHaveLength(15);
  expect(app!.reviewedTools?.read).toEqual(
    expect.arrayContaining([
      "list_deployments",
      "list_branches",
      "list_nodes",
      "get_deployment_settings",
      "read",
      "search",
      "query_analytics",
    ]),
  );
  expect(app!.reviewedTools?.write).toEqual(
    expect.arrayContaining([
      "add_comment",
      "create_branch",
      "move_node",
      "suggest_edit",
      "update_node",
      "upload_file",
    ]),
  );
  expect(app!.reviewedTools?.destructive).toEqual(
    expect.arrayContaining([
      "create_node",
      "delete_node",
      "discard",
      "edit_page",
      "publish",
      "update_config",
      "write_page",
    ]),
  );
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Mapbox in the app store with Bearer token primary, OAuth DCR secondary, reviewedTools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "mapbox");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/mapbox.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/mapbox-dark.svg");
  expect(app!.agentInstructions?.id).toBe("mapbox-default-v1");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-api-key", "mcp-oauth"]);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-api-key",
    transport: "mcp_remote",
    auth: "api_key",
    defaults: { serverUrl: "https://mcp.mapbox.com/mcp" },
  });
  expect(app!.methods[1]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    oauthClientRegistration: "dcr",
    defaults: { serverUrl: "https://mcp.mapbox.com/mcp" },
  });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(33);
  expect(app!.reviewedTools?.write).toEqual(["feedback_tool", "report_tool"]);
  expect(app!.reviewedTools?.destructive).toEqual([]);
  expect(app!.reviewedTools?.read).toEqual(expect.arrayContaining(["search_and_geocode_tool", "directions_tool", "elevation_tool", "render_map_tool"]));
  expect(recommendedDefaultsForApp(app!, "mcp-api-key")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Loops in the app store with reviewed REST tools and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "loops");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/loops.png");
  expect(app!.agentInstructions?.id).toBe("loops-default-v1");
  expect(app!.methods).toHaveLength(1);
  const method = app!.methods[0]!;
  expect(method.key).toBe("rest-api-key");
  expect(method.transport).toBe("rest_api");
  expect(method.auth).toBe("api_key");
  expect(method.defaults?.serverUrl).toBe("https://app.loops.so/api/v1");
  expect(method.keyPlacement).toEqual({
    location: "header",
    name: "Authorization",
    prefix: "Bearer ",
  });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect([...(app!.reviewedTools?.read ?? [])].sort()).toEqual([
    "loops_find_contact",
    "loops_list_contact_properties",
    "loops_list_mailing_lists",
    "loops_list_transactional_emails",
    "loops_test_api_key",
  ]);
  expect([...(app!.reviewedTools?.write ?? [])].sort()).toEqual([
    "loops_create_contact",
    "loops_send_event",
    "loops_update_contact",
  ]);
  expect(app!.reviewedTools?.destructive).toEqual([]);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Apify in the app store with Allowed defaults, reviewed MCP tools, and standing instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "apify");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/apify.svg");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(11);
  expect(app!.reviewedTools?.write).toHaveLength(2);
  expect(app!.reviewedTools?.destructive).toHaveLength(4);
  expect(app!.agentInstructions?.id).toBe("apify-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Browserbase in the app store with Allowed read/write defaults and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "browserbase");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/browserbase.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.browserbase.com/v1" },
    keyPlacement: { location: "header", name: "X-BB-API-Key" },
  });
  expect(app!.agentInstructions?.id).toBe("browserbase-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes DocuSeal in the app store with Allowed read/write defaults and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "docuseal");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/docuseal.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.docuseal.com" },
    keyPlacement: { location: "header", name: "X-Auth-Token" },
  });
  expect(app!.agentInstructions?.id).toBe("docuseal-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Eventbrite in the app store with Allowed read/write defaults and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "eventbrite");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/eventbrite.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://www.eventbriteapi.com/v3" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(app!.agentInstructions?.id).toBe("eventbrite-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Mux in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "mux");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/mux.png");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.methods.length).toBe(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.mux.com" },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Wistia in the app store with reviewed REST tools and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "wistia");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/wistia.svg");
  expect(app!.agentInstructions?.id).toBe("wistia-default-v1");
  expect(app!.methods).toHaveLength(1);
  const method = app!.methods[0]!;
  expect(method.key).toBe("rest-api-key");
  expect(method.transport).toBe("rest_api");
  expect(method.auth).toBe("api_key");
  expect(method.defaults?.serverUrl).toBe("https://api.wistia.com/v1");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect([...(app!.reviewedTools?.read ?? [])].sort()).toEqual([
    "wistia_get_account",
    "wistia_get_account_stats",
    "wistia_get_media",
    "wistia_get_project",
    "wistia_list_medias",
    "wistia_list_projects",
  ]);
  expect([...(app!.reviewedTools?.write ?? [])].sort()).toEqual([
    "wistia_create_project",
    "wistia_update_media",
  ]);
  expect(app!.reviewedTools?.destructive).toEqual([]);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Toggl Track in the app store with API-key REST method and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "toggl");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/toggl.svg");
  expect(app!.methods.map((method) => method.key)).toEqual(["rest-api-key"]);
  expect(app!.methods[0]?.auth).toBe("api_key");
  expect(app!.methods[0]?.keyPlacement).toEqual({ location: "header", name: "Authorization", prefix: "Bearer " });
  expect(app!.agentInstructions?.id).toBe("toggl-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Harvest in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "harvest");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/harvest.svg");
  expect(app!.methods.length).toBe(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.harvestapp.com/v2" },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Gumroad in the app store with reviewed REST defaults, quarantine, and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "gumroad");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/gumroad.svg");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(6);
  expect(app!.reviewedTools?.write).toHaveLength(2);
  expect(app!.agentInstructions?.id).toBe("gumroad-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes ngrok in the app store with REST API key, light/dark SVGs, and Allowed defaults", () => {
  const ngrok = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "ngrok");
  expect(ngrok).toBeDefined();
  expect(ngrok!.branding).toEqual({
    logoUrl: "/brands/apps/ngrok.svg",
    darkLogoUrl: "/brands/apps/ngrok-dark.svg",
  });
  expect(ngrok!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(ngrok!.methods[0]?.transport).toBe("rest_api");
  expect(ngrok!.methods[0]?.defaults).toEqual({
    serverUrl: "https://api.ngrok.com",
  });
  expect(ngrok!.methods[0]?.consoleLinks?.keys).toBe("https://dashboard.ngrok.com/api");
  expect(recommendedDefaultsForApp(ngrok!, "rest-api-key")).toEqual({
    access: "all_agents",
    askFirstRiskLevels: [],
  });
  expect(ngrok!.agentInstructions).toMatchObject({
    id: "ngrok-default-v1",
    version: 1,
  });
});

it("exposes Turso in the app store as a vaulted Platform API token REST connector with Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "turso");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/turso.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/turso-dark.svg");
  expect(app!.agentInstructions?.id).toBe("turso-default-v1");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.turso.tech/v1" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
    riskTier: "S3",
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Trigger.dev in the app store with REST API key auth, agent instructions, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "trigger-dev");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/trigger-dev.png");
  expect(app!.methods.map((method) => method.key)).toEqual(["rest-api-key"]);
  expect(app!.methods[0]?.auth).toBe("api_key");
  expect(app!.methods[0]?.keyPlacement).toEqual({ location: "header", name: "Authorization", prefix: "Bearer " });
  expect(app!.agentInstructions?.id).toBe("trigger-dev-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes DataForSEO in the app store with Allowed read defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "dataforseo");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/dataforseo.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]?.key).toBe("api-key");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes SEC EDGAR in the app store with Allowed read defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "sec-edgar");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/sec-edgar.svg");
  expect(app!.methods.length).toBe(1);
  expect(app!.methods[0]?.auth).toBe("none");
  expect(app!.methods[0]?.transport).toBe("rest_api");
  expect(app!.reviewedTools?.read).toHaveLength(5);
  expect(app!.reviewedTools?.write).toEqual([]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.agentInstructions?.id).toBe("sec-edgar-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Jira in the app store with reviewed tools, agent instructions, and Allowed read/write defaults", () => {
  const jira = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "jira");
  expect(jira).toBeDefined();
  expect(jira!.branding?.logoUrl).toBe("/brands/apps/jira.svg");
  expect(jira!.methods.map((m) => m.key)).toEqual(["mcp-oauth"]);
  expect(recommendedDefaultsForApp(jira!, "mcp-oauth")).toEqual({
    access: "all_agents",
    askFirstRiskLevels: [],
  });
  expect(jira!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(jira!.reviewedTools?.unlisted).toBe("write");
  expect(jira!.reviewedTools?.read).toEqual(
    expect.arrayContaining([
      "atlassianUserInfo",
      "getAccessibleAtlassianResources",
      "getVisibleJiraProjects",
      "getJiraIssue",
      "searchJiraIssuesUsingJql",
    ]),
  );
  expect(jira!.reviewedTools?.write).toEqual(
    expect.arrayContaining([
      "createJiraIssue",
      "editJiraIssue",
      "addCommentToJiraIssue",
      "transitionJiraIssue",
    ]),
  );
  expect(jira!.reviewedTools?.destructive).toEqual([]);
  expect(jira!.agentInstructions).toMatchObject({
    id: "jira-default-v1",
    version: 1,
  });
});

it("exposes Mixpanel in the app store with DCR OAuth, agent instructions, and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "mixpanel");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/mixpanel.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/mixpanel-dark.svg");
  expect(app!.agentInstructions?.id).toBe("mixpanel-default-v1");
  expect(app!.methods[0]?.oauthClientRegistration).toBe("dcr");
  expect(app!.methods[0]?.defaults?.serverUrl).toBe("https://mcp.mixpanel.com/mcp");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Coda in the app store with MCP-scoped API token, reviewed tools, and Allowed defaults", () => {
  const coda = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "coda");
  expect(coda).toBeDefined();
  expect(coda!.branding?.logoUrl).toBe("/brands/apps/coda.svg");
  expect(coda!.methods.map((m) => m.key)).toEqual(["mcp-api-key", "mcp-oauth"]);
  expect(coda!.methods[0]?.defaults).toEqual({
    serverUrl: "https://coda.io/apis/mcp",
  });
  expect(coda!.methods[0]?.consoleLinks?.keys).toBe(
    "https://coda.io/account?openDialog=CREATE_API_TOKEN&scopeType=mcp#apiSettings",
  );
  expect(recommendedDefaultsForApp(coda!, "mcp-api-key")).toEqual({
    access: "all_agents",
    askFirstRiskLevels: [],
  });
  expect(coda!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(coda!.reviewedTools?.read).toEqual(
    expect.arrayContaining(["whoami", "search", "document_outline", "content_read"]),
  );
  expect(coda!.reviewedTools?.write).toEqual(
    expect.arrayContaining(["page_create", "content_modify", "table_rows_manage"]),
  );
  expect(coda!.reviewedTools?.destructive).toEqual(
    expect.arrayContaining(["document_delete", "page_delete", "table_delete"]),
  );
  expect(coda!.agentInstructions).toMatchObject({
    id: "coda-default-v1",
    version: 1,
  });
});

it("ships live-verified reviewedTools, agentInstructions, and Allowed read/write defaults for Neon", () => {
  const app = getAppStoreDefinition("neon");
  expect(app).toBeDefined();
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.reviewedTools?.read?.length).toBe(60);
  expect(app!.reviewedTools?.write?.length).toBe(22);
  expect(app!.reviewedTools?.destructive?.length).toBe(61);
  expect(app!.reviewedTools?.read).toEqual(expect.arrayContaining(["list_projects", "describe_project", "list_branches", "get_database_tables"]));
  expect(app!.reviewedTools?.write).toEqual(expect.arrayContaining(["create_project", "create_branch", "prepare_database_migration"]));
  expect(app!.reviewedTools?.destructive).toEqual(expect.arrayContaining(["run_sql", "run_sql_transaction", "call_api", "delete_branch"]));
  expect(app!.agentInstructions).toMatchObject({
    id: "neon-default-v1",
    version: 1,
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Wix in the app store with OAuth DCR, dark branding, 35 reviewed tools, and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "wix");
  expect(app).toBeDefined();
  expect(app!.branding).toEqual({
    logoUrl: "/brands/apps/wix.svg",
    darkLogoUrl: "/brands/apps/wix-dark.svg",
  });
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    auth: "oauth",
    transport: "mcp_remote",
    ownershipModes: ["dcr"],
    defaults: { serverUrl: "https://mcp.wix.com/mcp", scopesHint: ["offline_access"] },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toHaveLength(25);
  expect(app!.reviewedTools?.read).toEqual(expect.arrayContaining(["ListWixSites", "GetSiteContext", "SearchWixRESTDocumentation"]));
  expect(app!.reviewedTools?.write).toHaveLength(6);
  expect(app!.reviewedTools?.write).toEqual(expect.arrayContaining(["CreateSiteFromTemplate", "UploadImageToWixSite"]));
  expect(app!.reviewedTools?.destructive).toHaveLength(4);
  expect(app!.reviewedTools?.destructive).toEqual(expect.arrayContaining(["ExecuteWixAPI", "CallWixSiteAPI", "ManageWixSite", "UploadHeadlessWebsiteFiles"]));
  expect(app!.agentInstructions?.id).toBe("wix-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
});

it("exposes Cloudflare in the app store with reviewed tools, agent instructions, and Allowed defaults", () => {
  const cf = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "cloudflare");
  expect(cf).toBeDefined();
  expect(cf!.branding?.logoUrl).toBe("/brands/apps/cloudflare.svg");
  expect(cf!.methods.map((m) => m.key)).toEqual(["mcp-oauth", "mcp-api-key"]);
  expect(recommendedDefaultsForApp(cf!, "mcp-oauth")).toEqual({
    access: "all_agents",
    askFirstRiskLevels: [],
  });
  expect(recommendedDefaultsForApp(cf!, "mcp-api-key")).toEqual({
    access: "all_agents",
    askFirstRiskLevels: [],
  });
  expect(cf!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(cf!.reviewedTools?.unlisted).toBe("write");
  expect(cf!.reviewedTools?.read).toEqual(
    expect.arrayContaining(["whoami", "docs", "search", "d1_studio", "usage_alert", "workers_diagram"]),
  );
  expect(cf!.reviewedTools?.write).toEqual(
    expect.arrayContaining(["alerting_policies_create", "d1_raw", "submit_feedback"]),
  );
  expect(cf!.reviewedTools?.destructive).toEqual(
    expect.arrayContaining(["execute", "alerting_policies_delete", "alerting_policies_update"]),
  );
  expect(cf!.agentInstructions).toMatchObject({
    id: "cloudflare-default-v1",
    version: 1,
  });
});

it("exposes PagerDuty in the app store with Allowed read/write defaults and reviewedTools", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "pagerduty");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/pagerduty.svg");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(11);
  expect(app!.reviewedTools?.write).toHaveLength(7);
  expect(app!.agentInstructions?.id).toBe("pagerduty-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("offers Miro hosted MCP via OAuth DCR with 42 reviewed tools, agent instructions, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "miro")!;
  expect(app).toBeDefined();
  expect(app.branding?.logoUrl).toBe("/brands/apps/miro.svg");
  expect(getAppDefinitionForUrl("https://mcp.miro.com/")?.slug).toBe("miro");
  expect(getAppDefinitionForUrl("https://miro.com/app/board/uXjVEDC-XBM=/")?.slug).toBe("miro");
  expect(app.agentInstructions?.id).toBe("miro-default-v1");
  expect(app.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app.reviewedTools?.read).toHaveLength(20);
  expect(app.reviewedTools?.write).toHaveLength(20);
  expect(app.reviewedTools?.destructive).toHaveLength(2);
  expect(app.reviewedTools?.read).toEqual(expect.arrayContaining(["user_who_am_i", "content_search", "table_get_latest_update_history"]));
  expect(app.reviewedTools?.write).toEqual(expect.arrayContaining(["board_create", "comment_create"]));
  expect(app.reviewedTools?.destructive).toEqual(expect.arrayContaining(["canvas_update_from_svg", "section_delete"]));
  expect(app.methods).toHaveLength(1);
  expect(app.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    oauthClientRegistration: "dcr",
    defaults: { serverUrl: "https://mcp.miro.com/" },
  });
  expect(recommendedDefaultsForApp(app, "mcp-oauth").askFirstRiskLevels).toEqual([]);
});

it("exposes Netlify in the app store with PAT + DCR OAuth, reviewed MCP tools, agent instructions, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "netlify");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/netlify.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/netlify-dark.svg");
  expect(app!.agentInstructions?.id).toBe("netlify-default-v1");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(12);
  expect(app!.reviewedTools?.write).toHaveLength(4);
  expect(app!.reviewedTools?.destructive).toHaveLength(2);
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-api-key", "mcp-oauth"]);
  expect(recommendedDefaultsForApp(app!, "mcp-api-key")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Postman in the app store with reviewed tools, agent instructions, and Allowed defaults", () => {
  const pm = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "postman");
  expect(pm).toBeDefined();
  expect(pm!.branding?.logoUrl).toBe("/brands/apps/postman.svg");
  expect(pm!.methods.map((m) => m.key)).toEqual(
    expect.arrayContaining(["mcp-oauth-minimal", "mcp-oauth-code", "mcp-oauth-full"]),
  );
  expect(recommendedDefaultsForApp(pm!, "mcp-oauth-full")).toEqual({
    access: "all_agents",
    askFirstRiskLevels: [],
  });
  expect(pm!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(pm!.reviewedTools?.unlisted).toBe("write");
  expect(pm!.reviewedTools?.read).toEqual(
    expect.arrayContaining(["getAuthenticatedUser", "getWorkspaces", "getCollections", "getEnvironments"]),
  );
  expect(pm!.reviewedTools?.write).toEqual(
    expect.arrayContaining(["createCollection", "createEnvironment", "createWorkspace"]),
  );
  expect(pm!.reviewedTools?.destructive).toEqual(
    expect.arrayContaining(["deleteCollection", "deleteEnvironment", "deleteWorkspace"]),
  );
  expect(pm!.agentInstructions).toMatchObject({
    id: "postman-default-v1",
    version: 1,
  });
});

it("exposes Cloudinary in the app store with reviewed tools, agent instructions, and Allowed defaults", () => {
  const cld = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "cloudinary");
  expect(cld).toBeDefined();
  expect(cld!.branding).toEqual({
    logoUrl: "/brands/apps/cloudinary.svg",
    darkLogoUrl: "/brands/apps/cloudinary-dark.svg",
  });
  expect(cld!.methods.map((m) => m.key)).toEqual(["mcp-oauth"]);
  expect(recommendedDefaultsForApp(cld!, "mcp-oauth")).toEqual({
    access: "all_agents",
    askFirstRiskLevels: [],
  });
  expect(cld!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(cld!.reviewedTools?.unlisted).toBe("write");
  expect(cld!.reviewedTools?.read).toEqual(
    expect.arrayContaining(["get-usage-details", "list-images", "search-assets", "get-video-generation-job"]),
  );
  expect(cld!.reviewedTools?.write).toEqual(
    expect.arrayContaining(["upload-asset", "create-folder", "asset-update"]),
  );
  expect(cld!.reviewedTools?.destructive).toEqual(
    expect.arrayContaining(["delete-asset", "delete-folder", "delete-collection"]),
  );
  expect(cld!.agentInstructions).toMatchObject({
    id: "cloudinary-default-v1",
    version: 1,
  });
});

it("exposes Kernel in the app store with Bearer API key default, dark branding, 38 reviewed tools, and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "kernel");
  expect(app).toBeDefined();
  expect(app!.branding).toEqual({
    logoUrl: "/brands/apps/kernel.svg",
    darkLogoUrl: "/brands/apps/kernel-dark.svg",
  });
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-api-key", "mcp-oauth"]);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-api-key",
    auth: "api_key",
    transport: "mcp_remote",
    defaults: { serverUrl: "https://mcp.onkernel.com/mcp" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(app!.methods[1]).toMatchObject({
    key: "mcp-oauth",
    auth: "oauth",
    transport: "mcp_remote",
    ownershipModes: ["dcr"],
    defaults: { serverUrl: "https://mcp.onkernel.com/mcp", scopesHint: ["openid"] },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toHaveLength(3);
  expect(app!.reviewedTools?.write).toHaveLength(5);
  expect(app!.reviewedTools?.destructive).toHaveLength(30);
  expect(app!.agentInstructions?.id).toBe("kernel-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
});

it("exposes Sanity in the app store with 76 reviewed MCP tools and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "sanity");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/sanity.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/sanity-dark.svg");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-oauth", "mcp-api-key"]);
  expect(app!.methods[0]!.grantKinds).toEqual(["user", "organization"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(37);
  expect(app!.reviewedTools?.write).toHaveLength(25);
  expect(app!.reviewedTools?.destructive).toHaveLength(14);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(recommendedDefaultsForApp(app!, "mcp-api-key")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Sentry in the app store with reviewed MCP tools, agent instructions, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "sentry");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/sentry.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/sentry-dark.svg");
  expect(app!.agentInstructions?.id).toBe("sentry-default-v1");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(54);
  expect(app!.reviewedTools?.write).toHaveLength(15);
  expect(app!.reviewedTools?.destructive).toHaveLength(14);
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(recommendedDefaultsForApp(app!, "mcp-user-token")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes TickTick in the app store with 63 reviewed MCP tools and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "ticktick");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/ticktick.svg");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-oauth"]);
  expect(app!.methods[0]!.grantKinds).toEqual(["user", "organization"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(33);
  expect(app!.reviewedTools?.write).toHaveLength(25);
  expect(app!.reviewedTools?.destructive).toHaveLength(5);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Ticket Tailor in the app store with OAuth DCR, reviewedTools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "ticket-tailor");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/ticket-tailor.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/ticket-tailor-dark.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    oauthClientRegistration: "dcr",
    defaults: {
      serverUrl: "https://mcp.tickettailor.ai/mcp",
      scopesHint: ["mcp.access"],
    },
  });
  expect(app!.reviewedTools).toMatchObject({
    unlisted: "write",
    quarantineNewEntries: true,
  });
  expect(app!.reviewedTools?.read).toHaveLength(21);
  expect(app!.reviewedTools?.write).toHaveLength(13);
  expect(app!.reviewedTools?.destructive).toHaveLength(31);
  expect(app!.reviewedTools?.read).toEqual(expect.arrayContaining(["overview_get", "event_series_get", "events_get", "orders_get"]));
  expect(app!.reviewedTools?.write).toEqual(expect.arrayContaining(["event_management", "product_create", "voucher_create"]));
  expect(app!.reviewedTools?.destructive).toEqual(expect.arrayContaining(["event_series_delete", "issued_ticket_void", "order_confirm_payment"]));
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("offers Todoist hosted MCP via API token and OAuth DCR with 55 reviewed tools and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "todoist")!;
  expect(app).toBeDefined();
  expect(app.branding?.logoUrl).toBe("/brands/apps/todoist.svg");
  expect(getAppDefinitionForUrl("https://ai.todoist.net/mcp")?.slug).toBe("todoist");
  expect(getAppDefinitionForUrl("https://app.todoist.com/app/today")?.slug).toBe("todoist");
  expect(app.agentInstructions?.id).toBe("todoist-default-v1");
  expect(app.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app.reviewedTools?.read).toHaveLength(25);
  expect(app.reviewedTools?.write).toHaveLength(15);
  expect(app.reviewedTools?.destructive).toHaveLength(15);
  expect(app.reviewedTools?.read).toEqual(expect.arrayContaining(["user-info", "find-tasks", "find-projects"]));
  expect(app.reviewedTools?.write).toEqual(expect.arrayContaining(["add-tasks", "add-comments"]));
  expect(app.reviewedTools?.destructive).toEqual(expect.arrayContaining(["complete-tasks", "delete-object"]));
  expect(app.methods.map((m) => m.key)).toEqual(["mcp-api-key", "mcp-oauth"]);
  for (const method of app.methods) {
    expect(recommendedDefaultsForApp(app, method.key).askFirstRiskLevels).toEqual([]);
  }
});

it("exposes Mem0 in the app store with reviewed MCP tools, agent instructions, and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "mem0");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/mem0.svg");
  expect(app!.agentInstructions?.id).toBe("mem0.usage");
  expect(app!.methods[0]?.defaults?.serverUrl).toBe("https://mcp.mem0.ai/mcp/");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(6);
  expect(app!.reviewedTools?.destructive).toHaveLength(5);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Daytona in the app store with agent instructions and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "daytona");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/daytona.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/daytona-dark.svg");
  expect(app!.agentInstructions?.id).toBe("daytona-default-v1");
  expect(app!.methods[0]?.key).toBe("workspace-diagnostics");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Honcho with 42 reviewed MCP tools, quarantineNewEntries, and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "honcho");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/honcho.svg");
  expect(app!.methods.length).toBe(1);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(26);
  expect(app!.reviewedTools?.write).toHaveLength(9);
  expect(app!.reviewedTools?.destructive).toHaveLength(7);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(recommendedDefaultsForApp(app!, "mcp-api-key")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Local Falcon in the app store with hosted MCP API key auth, reviewedTools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "local-falcon");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/local-falcon.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-api-key", "mcp-oauth"]);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-api-key",
    transport: "mcp_remote",
    auth: "api_key",
    defaults: { serverUrl: "https://mcp.localfalcon.com/mcp", mcpSessionRequired: true },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(app!.reviewedTools).toMatchObject({
    unlisted: "write",
    quarantineNewEntries: true,
  });
  expect(app!.reviewedTools?.read).toHaveLength(40);
  expect(app!.reviewedTools?.write).toHaveLength(3);
  expect(app!.reviewedTools?.destructive).toHaveLength(20);
  expect(app!.agentInstructions?.id).toBe("local-falcon-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes You.com with reviewed read-only tools, Track D instructions, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "youcom");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/youcom.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/youcom-dark.svg");
  expect(app!.agentInstructions?.id).toBe("youcom-default-v1");
  expect(app!.methods.find((m) => m.key === "mcp-oauth")).toMatchObject({
    oauthClientRegistration: "dcr",
  });
  expect(app!.methods.find((m) => m.key === "mcp-api-key")).toMatchObject({
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(5);
  expect(app!.reviewedTools?.write).toHaveLength(0);
  expect(app!.reviewedTools?.destructive).toHaveLength(0);
  expect(app!.reviewedTools?.read).toEqual(
    expect.arrayContaining([
      "you-balance",
      "you-contents",
      "you-discover",
      "you-extract",
      "you-search",
    ]),
  );
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Appwrite in the app store with 8 reviewed MCP tools, DCR, and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "appwrite");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/appwrite.svg");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-oauth"]);
  expect(app!.methods[0]!.oauthClientRegistration).toBe("dcr");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toEqual(expect.arrayContaining([
    "appwrite_get_context",
    "appwrite_search_tools",
    "appwrite_call_tool",
    "appwrite_search_docs",
    "appwrite_show",
  ]));
  expect(app!.reviewedTools?.write).toEqual(["appwrite_send_feedback"]);
  expect(app!.reviewedTools?.destructive).toEqual(expect.arrayContaining([
    "appwrite_call_write_tool",
    "appwrite_view_write",
  ]));
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Dub in the app store with hosted MCP API key, reviewed tools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "dub");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/dub.png");
  expect(app!.methods.map((method) => method.key)).toEqual(["mcp-api-key"]);
  expect(app!.methods[0]?.auth).toBe("api_key");
  expect(app!.methods[0]?.keyPlacement).toEqual({ location: "header", name: "Authorization", prefix: "Bearer " });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toHaveLength(27);
  expect(app!.reviewedTools?.write).toHaveLength(14);
  expect(app!.reviewedTools?.destructive).toHaveLength(31);
  expect(app!.reviewedTools?.read).toEqual(expect.arrayContaining(["get_links", "get_links_count", "list_domains", "retrieve_analytics"]));
  expect(app!.reviewedTools?.write).toEqual(expect.arrayContaining(["create_link", "create_tag", "create_folder"]));
  expect(app!.reviewedTools?.destructive).toEqual(expect.arrayContaining(["delete_link", "bulk_delete_links", "update_link", "ban_partner"]));
  expect(app!.agentInstructions?.id).toBe("dub-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes GrowthBook in the app store with Bearer API key primary, OAuth DCR secondary, 4 reviewed tools, and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "growthbook");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/growthbook.svg");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-api-key", "mcp-oauth"]);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-api-key",
    auth: "api_key",
    transport: "mcp_remote",
    defaults: { serverUrl: "https://mcp.growthbook.io/mcp" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(app!.methods[1]).toMatchObject({
    key: "mcp-oauth",
    auth: "oauth",
    oauthClientRegistration: "dcr",
    transport: "mcp_remote",
    ownershipModes: ["dcr"],
    defaults: {
      serverUrl: "https://mcp.growthbook.io/mcp",
      scopesHint: ["openid", "profile", "email", "offline_access"],
    },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toEqual(
    expect.arrayContaining(["growthbook_api_read", "growthbook_list_skills", "growthbook_read_skill"]),
  );
  expect(app!.reviewedTools?.read).toHaveLength(3);
  expect(app!.reviewedTools?.write).toHaveLength(0);
  expect(app!.reviewedTools?.destructive).toEqual(["growthbook_api_write"]);
  expect(app!.agentInstructions?.id).toBe("growthbook-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
});

it("exposes Featurebase in the app store with OAuth DCR, reviewedTools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "featurebase");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/featurebase.png");
  expect(app!.agentInstructions?.id).toBe("featurebase-default-v1");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    oauthClientRegistration: "dcr",
    defaults: { serverUrl: "https://mcp.featurebase.app/mcp", scopesHint: ["mcp:read", "mcp:write"] },
  });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(152);
  expect(app!.reviewedTools?.write).toHaveLength(21);
  expect(app!.reviewedTools?.destructive).toHaveLength(111);
  expect(app!.reviewedTools?.read).toEqual(expect.arrayContaining(["featurebase_whoami", "feedback_boards_list", "feedback_posts_list"]));
  expect(app!.reviewedTools?.write).toEqual(expect.arrayContaining(["feedback_posts_voters_add", "helpCenter_articles_create", "webhooks_create"]));
  expect(app!.reviewedTools?.destructive).toEqual(expect.arrayContaining(["feedback_posts_delete", "outbound_changelogs_publish", "webhooks_delete"]));
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Fillout in the app store with 45 reviewed MCP tools, Bearer API key + OAuth DCR, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "fillout");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/fillout.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-api-key", "mcp-oauth"]);
  expect(app!.methods[1]!.oauthClientRegistration).toBe("dcr");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(16);
  expect(app!.reviewedTools?.write).toHaveLength(17);
  expect(app!.reviewedTools?.destructive).toHaveLength(12);
  expect(app!.reviewedTools?.read).toEqual(expect.arrayContaining([
    "list_workspaces",
    "get_workspace",
    "get_table_schema",
    "query_records",
    "execute_sql",
  ]));
  expect(app!.reviewedTools?.write).toEqual(expect.arrayContaining([
    "create_workspace",
    "create_table",
    "create_record",
    "bulk_create_records",
  ]));
  expect(app!.reviewedTools?.destructive).toEqual(expect.arrayContaining([
    "delete_table",
    "delete_field",
    "delete_record",
    "update_record",
    "trash_app",
  ]));
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(recommendedDefaultsForApp(app!, "mcp-api-key")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Jam (jam-dev) in the app store with Bearer PAT primary, OAuth DCR secondary, reviewedTools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "jam-dev");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/jam-dev.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/jam-dev-dark.svg");
  expect(app!.agentInstructions?.id).toBe("jam-dev-default-v1");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-api-key", "mcp-oauth"]);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-api-key",
    transport: "mcp_remote",
    auth: "api_key",
    defaults: { serverUrl: "https://mcp.jam.dev/mcp" },
  });
  expect(app!.methods[1]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    oauthClientRegistration: "dcr",
    defaults: { serverUrl: "https://mcp.jam.dev/mcp", scopesHint: ["mcp:read", "mcp:write"] },
  });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(22);
  expect(app!.reviewedTools?.write).toHaveLength(3);
  expect(app!.reviewedTools?.destructive).toHaveLength(15);
  expect(app!.reviewedTools?.read).toEqual(expect.arrayContaining(["listJams", "listFolders", "listMembers", "getDetails"]));
  expect(app!.reviewedTools?.write).toEqual(expect.arrayContaining(["addResource", "markRelated", "submitFeedback"]));
  expect(app!.reviewedTools?.destructive).toEqual(expect.arrayContaining(["deleteJam", "deleteFolder", "deleteComment"]));
  expect(recommendedDefaultsForApp(app!, "mcp-api-key")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Fibery in the app store with reviewed REST tools and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "fibery");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/fibery.svg");
  expect(app!.agentInstructions?.id).toBe("fibery-default-v1");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    keyPlacement: {
      location: "header",
      name: "Authorization",
      prefix: "Bearer ",
    },
    defaults: {
      serverUrl: "https://fibery.io/api",
    },
  });
  expect(app!.reviewedTools?.read).toHaveLength(4);
  expect(app!.reviewedTools?.write).toHaveLength(2);
  expect(app!.reviewedTools?.destructive).toHaveLength(0);
  expect(app!.reviewedTools?.read).toEqual(
    expect.arrayContaining([
      "fibery_list_databases",
      "fibery_get_database_schema",
      "fibery_query_entities",
      "fibery_get_entity",
    ]),
  );
  expect(app!.reviewedTools?.write).toEqual(
    expect.arrayContaining([
      "fibery_create_entity",
      "fibery_update_entity",
    ]),
  );
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes E2B in the app store as a vaulted X-API-Key REST connector with Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "e2b");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/e2b.png");
  expect(app!.agentInstructions?.id).toBe("e2b-default-v1");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.e2b.dev" },
    keyPlacement: { location: "header", name: "X-API-Key", prefix: "" },
    riskTier: "S4",
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Clockify in the app store as a vaulted X-Api-Key REST connector with Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "clockify");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/clockify.svg");
  expect(app!.agentInstructions?.id).toBe("clockify-default-v1");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.clockify.me/api/v1" },
    keyPlacement: { location: "header", name: "X-Api-Key", prefix: "" },
    riskTier: "S3",
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Checkly in the app store with Allowed read/write defaults and standing instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "checkly");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/checkly.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.agentInstructions?.id).toBe("checkly-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes UptimeRobot in the app store with reviewed REST tools and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "uptimerobot");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/uptimerobot.png");
  expect(app!.agentInstructions?.id).toBe("uptimerobot-default-v1");
  expect(app!.methods).toHaveLength(1);
  const method = app!.methods[0]!;
  expect(method.key).toBe("rest-api-key");
  expect(method.transport).toBe("rest_api");
  expect(method.auth).toBe("api_key");
  expect(method.defaults?.serverUrl).toBe("https://api.uptimerobot.com/v2");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect([...(app!.reviewedTools?.read ?? [])].sort()).toEqual([
    "uptimerobot_get_account_details",
    "uptimerobot_list_alert_contacts",
    "uptimerobot_list_monitors",
    "uptimerobot_list_status_pages",
  ]);
  expect([...(app!.reviewedTools?.write ?? [])].sort()).toEqual([
    "uptimerobot_create_monitor",
    "uptimerobot_edit_monitor",
  ]);
  expect(app!.reviewedTools?.destructive).toEqual(["uptimerobot_delete_monitor"]);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Inngest in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "inngest");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/inngest.png");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Flagsmith in the app store as a vaulted Admin API key REST connector with Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "flagsmith");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/flagsmith.png");
  expect(app!.agentInstructions?.id).toBe("flagsmith-default-v1");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.flagsmith.com/api/v1" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Api-Key " },
    riskTier: "S3",
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Rollbar in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "rollbar");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/rollbar.png");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Bugsnag in the app store with reviewed REST defaults, quarantine, and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "bugsnag");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/bugsnag.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(6);
  expect(app!.reviewedTools?.write).toHaveLength(2);
  expect(app!.agentInstructions?.id).toBe("bugsnag-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Capsule CRM in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "capsule-crm");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/capsule-crm.png");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Buttondown in the app store with reviewed REST API key auth, reviewedTools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "buttondown");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/buttondown.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.buttondown.com/v1" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Token " },
  });
  expect(app!.reviewedTools).toMatchObject({
    unlisted: "write",
    quarantineNewEntries: true,
  });
  expect(app!.reviewedTools?.read).toHaveLength(6);
  expect(app!.reviewedTools?.write).toHaveLength(2);
  expect(app!.reviewedTools?.destructive).toHaveLength(0);
  expect(app!.agentInstructions?.id).toBe("buttondown-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes EmailOctopus in the app store with reviewed REST defaults, quarantine, and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "emailoctopus");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/emailoctopus.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(6);
  expect(app!.reviewedTools?.write).toHaveLength(2);
  expect(app!.agentInstructions?.id).toBe("emailoctopus-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Instatus in the app store with Allowed defaults, reviewed REST tools, and standing instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "instatus");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/instatus.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(5);
  expect(app!.reviewedTools?.write).toHaveLength(3);
  expect(app!.agentInstructions?.id).toBe("instatus-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Weaviate Cloud REST API v1 in the app store with clusterHost and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "weaviate");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/weaviate.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.weaviate.cloud/v1" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(app!.methods[0]!.tenantFields).toHaveLength(1);
  expect(app!.methods[0]!.tenantFields![0]!.key).toBe("clusterHost");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toHaveLength(5);
  expect(app!.reviewedTools?.write).toHaveLength(2);
  expect(app!.agentInstructions?.id).toBe("weaviate-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Descope in the app store with reviewed REST Management API key auth, reviewedTools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "descope");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/descope.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(5);
  expect(app!.reviewedTools?.write).toHaveLength(2);
  expect(app!.agentInstructions?.id).toBe("descope-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Knock in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "knock");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/knock.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/knock-dark.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]?.transport).toBe("mcp_remote");
  expect(app!.methods[0]?.oauthClientRegistration).toBe("dcr");
  expect(app!.methods[0]?.defaults?.serverUrl).toBe("https://mcp.knock.app/mcp");
  expect(app!.reviewedTools?.read).toHaveLength(10);
  expect(app!.reviewedTools?.write).toHaveLength(3);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.agentInstructions?.id).toBe("knock-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Svix in the app store with reviewed REST API key auth, reviewedTools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "svix");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/svix.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(5);
  expect(app!.reviewedTools?.write).toHaveLength(2);
  expect(app!.agentInstructions?.id).toBe("svix-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Courier in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "courier");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/courier.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]?.transport).toBe("rest_api");
  expect(app!.methods[0]?.defaults?.serverUrl).toBe("https://api.courier.com");
  expect(app!.reviewedTools?.read).toHaveLength(5);
  expect(app!.reviewedTools?.write).toHaveLength(2);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.agentInstructions?.id).toBe("courier-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Meilisearch in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "meilisearch");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/meilisearch.png");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Liveblocks in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "liveblocks");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/liveblocks.png");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Stytch in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "stytch");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/stytch.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]?.transport).toBe("rest_api");
  expect(app!.methods[0]?.defaults?.serverUrl).toBe("https://api.stytch.com");
  expect(app!.reviewedTools?.read).toHaveLength(4);
  expect(app!.reviewedTools?.write).toHaveLength(2);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.agentInstructions?.id).toBe("stytch-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Novu in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "novu");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/novu.png");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Pusher in the app store with Allowed read/write defaults, reviewedTools, and agentInstructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "pusher");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/pusher.png");
  expect(app!.methods.map((method) => method.key)).toEqual(["api-key"]);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(app!.reviewedTools).toMatchObject({
    read: ["pusher_list_channels", "pusher_get_channel", "pusher_get_channel_users"],
    write: ["pusher_trigger_event", "pusher_trigger_batch"],
    destructive: [],
    unlisted: "write",
    quarantineNewEntries: true,
  });
  expect(app!.agentInstructions?.id).toBe("pusher-default-v1");
});

it("exposes Bunny.net in the app store with Allowed defaults and reviewed tools", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "bunny-net");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/bunny-net.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.reviewedTools).toEqual({
    reviewedAt: "2026-12-13",
    quarantineNewEntries: true,
    read: [
      "bunny_net_list_pull_zones",
      "bunny_net_list_storage_zones",
      "bunny_net_get_storage_zone",
      "bunny_net_list_dns_zones",
      "bunny_net_list_regions",
    ],
    write: ["bunny_net_purge_pull_zone_cache", "bunny_net_purge_url"],
    destructive: [],
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Nhost in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "nhost");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/nhost.svg");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Salesflare in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "salesflare");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/salesflare.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.salesflare.com" },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.reviewedTools?.read).toHaveLength(6);
  expect(app!.reviewedTools?.write).toHaveLength(2);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes SavvyCal in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "savvycal");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/savvycal.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]?.key).toBe("api-key");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Deepnote in the app store with API-key primary, OAuth DCR secondary, and Allowed read/write defaults", () => {
  const app = getAppStoreDefinition("deepnote");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/deepnote.svg");
  expect(app!.redirectConstraints).toBe("https-or-loopback-http");
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.reviewedTools?.read?.length).toBe(25);
  expect(app!.reviewedTools?.write?.length).toBe(19);
  expect(app!.reviewedTools?.destructive?.length).toBe(9);
  expect(app!.reviewedTools?.read).toEqual(expect.arrayContaining(["get_me", "list_projects", "get_notebook", "read_file"]));
  expect(app!.reviewedTools?.write).toEqual(expect.arrayContaining(["create_project", "create_notebook", "create_run", "write_file"]));
  expect(app!.reviewedTools?.destructive).toEqual(expect.arrayContaining(["delete_project", "delete_notebook", "delete_file", "stop_machine"]));
  expect(app!.agentInstructions).toMatchObject({
    id: "deepnote-default-v1",
    version: 1,
  });
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-api-key", "mcp-oauth"]);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Crowdin in the app store with REST API v2, agent instructions, and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "crowdin");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/crowdin.png");
  expect(app!.agentInstructions?.id).toBe("crowdin-default-v1");
  expect(app!.methods[0]?.transport).toBe("rest_api");
  expect(app!.methods[0]?.defaults?.serverUrl).toBe("https://api.crowdin.com/api/v2");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes PubMed in the app store with public + API-key REST methods and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "pubmed");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/pubmed.svg");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-public", "rest-api-key"]);
  expect(recommendedDefaultsForApp(app!, "rest-public")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(recommendedDefaultsForApp(app!, "rest-api-key")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes ClinicalTrials.gov in the app store with public REST method and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "clinicaltrials-gov");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/clinicaltrials-gov.png");
  expect(app!.agentInstructions?.id).toBe("clinicaltrials-gov-default-v1");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-public",
    transport: "rest_api",
    auth: "none",
    defaults: { serverUrl: "https://clinicaltrials.gov/api/v2" },
  });
  expect(recommendedDefaultsForApp(app!, "rest-public")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Semantic Scholar in the app store with public & API-key REST methods and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "semantic-scholar");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/semantic-scholar.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/semantic-scholar-dark.svg");
  expect(app!.methods.map((method) => method.key)).toEqual(["rest-public", "rest-api-key"]);
  expect(app!.methods[0]?.auth).toBe("none");
  expect(app!.methods[1]?.auth).toBe("api_key");
  expect(app!.methods[1]?.keyPlacement).toEqual({ location: "header", name: "x-api-key", prefix: "" });
  expect(app!.agentInstructions?.id).toBe("semantic-scholar-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes CoinGecko in the app store with 1-click public REST primary, optional Demo API key, 7 reviewed read tools, and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "coingecko");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/coingecko.svg");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-public", "rest-api-key"]);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-public",
    auth: "none",
    transport: "rest_api",
    defaults: { serverUrl: "https://api.coingecko.com/api/v3" },
  });
  expect(app!.methods[1]).toMatchObject({
    key: "rest-api-key",
    auth: "api_key",
    transport: "rest_api",
    defaults: { serverUrl: "https://api.coingecko.com/api/v3" },
    keyPlacement: { location: "header", name: "x-cg-demo-api-key", prefix: null },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toHaveLength(7);
  expect(app!.reviewedTools?.read).toEqual(
    expect.arrayContaining(["coingecko_ping", "coingecko_get_simple_price", "coingecko_get_coin_markets", "coingecko_get_global"]),
  );
  expect(app!.reviewedTools?.write).toHaveLength(0);
  expect(app!.reviewedTools?.destructive).toHaveLength(0);
  expect(app!.agentInstructions?.id).toBe("coingecko-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
});

it("exposes Prismic in the app store with OAuth DCR, reviewedTools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "prismic");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/prismic.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/prismic-dark.svg");
  expect(app!.agentInstructions?.id).toBe("prismic-default-v1");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    oauthClientRegistration: "dcr",
    defaults: { serverUrl: "https://mcp.prismic.io/mcp" },
  });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(24);
  expect(app!.reviewedTools?.write).toHaveLength(7);
  expect(app!.reviewedTools?.destructive).toHaveLength(10);
  expect(app!.reviewedTools?.read).toEqual(expect.arrayContaining(["list_repositories", "list_locales", "query_documents"]));
  expect(app!.reviewedTools?.write).toEqual(expect.arrayContaining(["create_document", "create_release", "upload_asset"]));
  expect(app!.reviewedTools?.destructive).toEqual(expect.arrayContaining(["archive_documents", "delete_releases", "publish_release"]));
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Mermaid Chart in the app store with 34 reviewed MCP tools, DCR, and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "mermaid-chart");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/mermaid-chart.svg");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-oauth"]);
  expect(app!.methods[0]!.oauthClientRegistration).toBe("dcr");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(24);
  expect(app!.reviewedTools?.write).toHaveLength(10);
  expect(app!.reviewedTools?.destructive).toEqual([]);
  expect(app!.reviewedTools?.read).toEqual(expect.arrayContaining([
    "list_mermaid_chart_projects",
    "list_mermaid_chart_diagrams",
    "get_mermaid_chart_diagram",
    "validate_and_render_mermaid_diagram",
  ]));
  expect(app!.reviewedTools?.write).toEqual(expect.arrayContaining([
    "create_mermaid_chart_diagram",
    "update_mermaid_chart_diagram",
    "repair_mermaid_chart_diagram",
    "chat_with_mermaid_ai",
  ]));
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Zenodo in the app store with public & API-key REST methods and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "zenodo");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/zenodo.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/zenodo-dark.svg");
  expect(app!.methods.map((method) => method.key)).toEqual(["rest-public", "rest-api-key"]);
  expect(app!.methods[0]?.auth).toBe("none");
  expect(app!.methods[1]?.auth).toBe("api_key");
  expect(app!.methods[1]?.keyPlacement).toEqual({ location: "header", name: "Authorization", prefix: "Bearer " });
  expect(app!.agentInstructions?.id).toBe("zenodo-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Figshare in the app store as a 1-click public REST connector with Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "figshare");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/figshare.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/figshare-dark.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-public",
    transport: "rest_api",
    auth: "none",
    defaults: { serverUrl: "https://api.figshare.com/v2" },
    riskTier: "S1",
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes DEV.to in the app store with public & API-key REST methods and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "dev-to");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/dev-to.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/dev-to-dark.svg");
  expect(app!.methods.map((method) => method.key)).toEqual(["rest-public", "rest-api-key"]);
  expect(app!.methods[0]?.auth).toBe("none");
  expect(app!.methods[1]?.auth).toBe("api_key");
  expect(app!.methods[1]?.keyPlacement).toEqual({ location: "header", name: "api-key", prefix: "" });
  expect(app!.agentInstructions?.id).toBe("dev-to-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Softr in the app store with 174 reviewed MCP tools, vaulted PAT, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "softr");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/softr.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(64);
  expect(app!.reviewedTools?.write).toHaveLength(31);
  expect(app!.reviewedTools?.destructive).toHaveLength(79);
  expect(app!.reviewedTools?.read).toEqual(expect.arrayContaining([
    "workspace_list",
    "database_list",
    "database_get_table",
    "application_list",
  ]));
  expect(app!.reviewedTools?.write).toEqual(expect.arrayContaining([
    "application_create",
    "application_add_user",
  ]));
  expect(app!.reviewedTools?.destructive).toEqual(expect.arrayContaining([
    "application_call_server_function",
    "application_configure_sign_in",
  ]));
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(recommendedDefaultsForApp(app!, "mcp-api-key")).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Hashnode in the app store with OAuth DCR, reviewed tools, and Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "hashnode");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/hashnode.svg");
  expect(app!.agentInstructions?.id).toBe("hashnode-default-v1");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    oauthClientRegistration: "dcr",
    defaults: {
      serverUrl: "https://mcp.hashnode.com/mcp",
    },
  });
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(21);
  expect(app!.reviewedTools?.write).toHaveLength(9);
  expect(app!.reviewedTools?.destructive).toHaveLength(2);
  expect(app!.reviewedTools?.read).toEqual(
    expect.arrayContaining([
      "whoami",
      "list_publications",
      "list_posts",
      "get_post",
      "get_post_by_slug",
      "list_drafts",
      "search_posts",
    ]),
  );
  expect(app!.reviewedTools?.write).toEqual(
    expect.arrayContaining([
      "create_draft",
      "create_post",
      "publish_draft",
      "update_post",
      "confirm_image_upload",
      "submit_draft_for_review",
      "reject_draft_submission",
    ]),
  );
  expect(app!.reviewedTools?.destructive).toEqual(
    expect.arrayContaining([
      "delete_draft",
      "delete_post",
    ]),
  );
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Zeplin in the app store with reviewed REST tools and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "zeplin");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/zeplin.svg");
  expect(app!.agentInstructions?.id).toBe("zeplin-default-v1");
  expect(app!.methods).toHaveLength(1);
  const method = app!.methods[0]!;
  expect(method.key).toBe("rest-api-key");
  expect(method.transport).toBe("rest_api");
  expect(method.auth).toBe("api_key");
  expect(method.defaults?.serverUrl).toBe("https://api.zeplin.dev/v1");
  expect(method.keyPlacement).toEqual({
    location: "header",
    name: "Authorization",
    prefix: "Bearer ",
  });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect([...(app!.reviewedTools?.read ?? [])].sort()).toEqual([
    "zeplin_get_current_user",
    "zeplin_get_project",
    "zeplin_get_screen",
    "zeplin_list_components",
    "zeplin_list_projects",
    "zeplin_list_screens",
    "zeplin_list_styleguides",
  ]);
  expect(app!.reviewedTools?.write).toEqual(["zeplin_create_screen_note"]);
  expect(app!.reviewedTools?.destructive).toEqual([]);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Storyblok in the app store as a vaulted PAT REST connector with Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "storyblok");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/storyblok.svg");
  expect(app!.agentInstructions?.id).toBe("storyblok-default-v1");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://mapi.storyblok.com/v1" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "" },
    riskTier: "S3",
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Printify in the app store with Allowed read/write defaults and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "printify");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/printify.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.printify.com/v1" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(app!.agentInstructions?.id).toBe("printify-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Shippo in the app store as a vaulted API token REST connector with Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "shippo");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/shippo.png");
  expect(app!.agentInstructions?.id).toBe("shippo-default-v1");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.goshippo.com" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "ShippoToken " },
    riskTier: "S3",
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Alpha Vantage in the app store with reviewed read-only REST tools and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "alpha-vantage");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/alpha-vantage.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/alpha-vantage-dark.svg");
  expect(app!.agentInstructions?.id).toBe("alpha-vantage-default-v1");
  expect(app!.methods).toHaveLength(1);
  const method = app!.methods[0]!;
  expect(method.key).toBe("rest-api-key");
  expect(method.transport).toBe("rest_api");
  expect(method.auth).toBe("api_key");
  expect(method.defaults?.serverUrl).toBe("https://www.alphavantage.co");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect([...(app!.reviewedTools?.read ?? [])].sort()).toEqual([
    "alpha_vantage_get_company_overview",
    "alpha_vantage_get_daily_series",
    "alpha_vantage_get_fx_rate",
    "alpha_vantage_get_market_status",
    "alpha_vantage_get_news_sentiment",
    "alpha_vantage_get_quote",
    "alpha_vantage_search_symbols",
  ]);
  expect(app!.reviewedTools?.write).toEqual([]);
  expect(app!.reviewedTools?.destructive).toEqual([]);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes CoinMarketCap in the app store with Allowed read defaults and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "coinmarketcap");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/coinmarketcap.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://pro-api.coinmarketcap.com/v1" },
    keyPlacement: { location: "header", name: "X-CMC_PRO_API_KEY" },
  });
  expect(app!.agentInstructions?.id).toBe("coinmarketcap-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Twelve Data in the app store as a vaulted API key read-only REST connector with Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "twelve-data");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/twelve-data.png");
  expect(app!.agentInstructions?.id).toBe("twelve-data-default-v1");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.twelvedata.com" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "apikey " },
    riskTier: "S1",
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes CloudConvert in the app store with reviewed REST tools and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "cloudconvert");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/cloudconvert.png");
  expect(app!.agentInstructions?.id).toBe("cloudconvert-default-v1");
  expect(app!.methods).toHaveLength(1);
  const method = app!.methods[0]!;
  expect(method.key).toBe("rest-api-key");
  expect(method.transport).toBe("rest_api");
  expect(method.auth).toBe("api_key");
  expect(method.defaults?.serverUrl).toBe("https://api.cloudconvert.com/v2");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect([...(app!.reviewedTools?.read ?? [])].sort()).toEqual([
    "cloudconvert_get_current_user",
    "cloudconvert_get_job",
    "cloudconvert_get_task",
    "cloudconvert_list_convert_formats",
    "cloudconvert_list_jobs",
    "cloudconvert_list_tasks",
  ]);
  expect([...(app!.reviewedTools?.write ?? [])].sort()).toEqual([
    "cloudconvert_cancel_task",
    "cloudconvert_create_job",
  ]);
  expect(app!.reviewedTools?.destructive).toEqual([]);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes ConvertAPI in the app store with Allowed read/write defaults and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "convertapi");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/convertapi.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://v2.convertapi.com" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(app!.agentInstructions?.id).toBe("convertapi-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes ZeroBounce in the app store with Allowed defaults and standing instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "zerobounce");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/zerobounce.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.agentInstructions?.id).toBe("zerobounce-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes HTML/CSS to Image in the app store as a vaulted User ID + API key REST connector with Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "htmlcss-to-image");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/htmlcss-to-image.png");
  expect(app!.agentInstructions?.id).toBe("htmlcss-to-image-default-v1");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://hcti.io/v1" },
    riskTier: "S3",
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Visualping in the app store with Allowed read/write defaults and standing instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "visualping");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/visualping.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.agentInstructions?.id).toBe("visualping-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Hygraph in the app store with Allowed read/write defaults and standing instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "hygraph");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/hygraph.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.agentInstructions?.id).toBe("hygraph-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Templated in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "templated");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/templated.png");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Olostep in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "olostep");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/olostep.png");
  expect(app!.methods.length).toBe(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.olostep.com/v1" },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Orshot in the app store with Allowed read/write defaults and standing instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "orshot");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/orshot.svg");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.agentInstructions?.id).toBe("orshot-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Refiner in the app store with reviewed REST defaults, quarantine, and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "refiner");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/refiner.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(6);
  expect(app!.reviewedTools?.write).toHaveLength(2);
  expect(app!.agentInstructions?.id).toBe("refiner-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes PDF4me in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "pdf4me");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/pdf4me.png");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Finnhub in the app store with Allowed read defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "finnhub");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/finnhub.png");
  expect(app!.methods.length).toBe(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://finnhub.io/api/v1" },
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Short.io in the app store with Allowed read/write defaults and standing instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "short-io");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/short-io.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.agentInstructions?.id).toBe("short-io-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Typefully in the app store with Allowed defaults, reviewed MCP tools, and standing instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "typefully");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/typefully.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(13);
  expect(app!.reviewedTools?.write).toHaveLength(13);
  expect(app!.reviewedTools?.destructive).toHaveLength(3);
  expect(app!.agentInstructions?.id).toBe("typefully-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Survicate in the app store with reviewed read-only REST defaults, dark branding, quarantine, and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "survicate");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/survicate.png");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/survicate-dark.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(6);
  expect(app!.reviewedTools?.write).toHaveLength(0);
  expect(app!.agentInstructions?.id).toBe("survicate-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Vimeo in the app store with Allowed defaults, reviewed MCP tools, and standing instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "vimeo");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/vimeo.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["mcp-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(3);
  expect(app!.reviewedTools?.write).toHaveLength(1);
  expect(app!.reviewedTools?.destructive).toHaveLength(1);
  expect(app!.agentInstructions?.id).toBe("vimeo-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Jina AI hosted MCP in the app store with reviewed read tools and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "jina");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/jina.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-api-key",
    transport: "mcp_remote",
    auth: "api_key",
    defaults: { serverUrl: "https://mcp.jina.ai/v1" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toHaveLength(12);
  expect(app!.agentInstructions?.id).toBe("jina-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Serper in the app store with Allowed defaults, reviewed REST tools, and standing instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "serper");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/serper.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(7);
  expect(app!.reviewedTools?.write).toHaveLength(0);
  expect(app!.agentInstructions?.id).toBe("serper-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes People Data Labs in the app store with reviewed REST API key auth, reviewedTools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "peopledatalabs");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/peopledatalabs.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.peopledatalabs.com/v5" },
    keyPlacement: { location: "header", name: "X-Api-Key" },
  });
  expect(app!.reviewedTools).toMatchObject({
    unlisted: "write",
    quarantineNewEntries: true,
  });
  expect(app!.reviewedTools?.read).toHaveLength(7);
  expect(app!.reviewedTools?.write).toHaveLength(0);
  expect(app!.reviewedTools?.destructive).toHaveLength(0);
  expect(app!.agentInstructions?.id).toBe("peopledatalabs-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Prospeo in the app store with Allowed defaults, reviewed REST tools, and standing instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "prospeo");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/prospeo.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(5);
  expect(app!.reviewedTools?.write).toHaveLength(0);
  expect(app!.agentInstructions?.id).toBe("prospeo-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes RocketReach REST API v2 in the app store with reviewed read tools and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "rocket-reach");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/rocket-reach.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.rocketreach.co/api/v2" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toHaveLength(6);
  expect(app!.agentInstructions?.id).toBe("rocket-reach-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes TinyURL in the app store with reviewed REST API key auth, reviewedTools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "tinyurl");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/tinyurl.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.tinyurl.com" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(app!.reviewedTools).toMatchObject({
    unlisted: "write",
    quarantineNewEntries: true,
  });
  expect(app!.reviewedTools?.read).toHaveLength(3);
  expect(app!.reviewedTools?.write).toHaveLength(4);
  expect(app!.reviewedTools?.destructive).toHaveLength(0);
  expect(app!.agentInstructions?.id).toBe("tinyurl-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Rebrandly in the app store with Allowed defaults, reviewed REST tools, and standing instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "rebrandly");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/rebrandly.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(6);
  expect(app!.reviewedTools?.write).toHaveLength(2);
  expect(app!.agentInstructions?.id).toBe("rebrandly-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Unsplash REST API in the app store with light/dark branding and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "unsplash");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/unsplash.png");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/unsplash-dark.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.unsplash.com" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toHaveLength(7);
  expect(app!.agentInstructions?.id).toBe("unsplash-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes GIPHY in the app store with reviewed REST API key auth, reviewedTools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "giphy");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/giphy.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.giphy.com/v1" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(app!.reviewedTools).toMatchObject({
    unlisted: "write",
    quarantineNewEntries: true,
  });
  expect(app!.reviewedTools?.read).toHaveLength(7);
  expect(app!.reviewedTools?.write).toHaveLength(0);
  expect(app!.reviewedTools?.destructive).toHaveLength(0);
  expect(app!.agentInstructions?.id).toBe("giphy-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes ScrapingBee in the app store with Allowed defaults, reviewed REST tools, and standing instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "scrapingbee");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/scrapingbee.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(4);
  expect(app!.reviewedTools?.write).toHaveLength(0);
  expect(app!.agentInstructions?.id).toBe("scrapingbee-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Polygon.io in the app store with reviewed REST API key auth, reviewedTools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "polygon-io");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/polygon-io.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.polygon.io" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(app!.reviewedTools).toMatchObject({
    unlisted: "write",
    quarantineNewEntries: true,
  });
  expect(app!.reviewedTools?.read).toHaveLength(7);
  expect(app!.reviewedTools?.write).toHaveLength(0);
  expect(app!.reviewedTools?.destructive).toHaveLength(0);
  expect(app!.agentInstructions?.id).toBe("polygon-io-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Healthchecks.io REST API v3 in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "healthchecks");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/healthchecks.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://healthchecks.io/api/v3" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toHaveLength(6);
  expect(app!.reviewedTools?.write).toHaveLength(3);
  expect(app!.agentInstructions?.id).toBe("healthchecks-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes TMDB in the app store with Allowed defaults, reviewed REST tools, and standing instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "tmdb");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/tmdb.svg");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(7);
  expect(app!.reviewedTools?.write).toHaveLength(0);
  expect(app!.agentInstructions?.id).toBe("tmdb-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Abstract API in the app store with reviewed REST API key auth, reviewedTools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "abstractapi");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/abstractapi.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(5);
  expect(app!.agentInstructions?.id).toBe("abstractapi-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Microlink in the app store with public & Pro REST methods, reviewedTools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "microlink");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/microlink.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-public", "rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(5);
  expect(app!.agentInstructions?.id).toBe("microlink-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Open Library public REST in the app store with Allowed read defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "open-library");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/open-library.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "public-rest",
    transport: "rest_api",
    auth: "none",
    defaults: { serverUrl: "https://openlibrary.org" },
  });
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toHaveLength(7);
  expect(app!.agentInstructions?.id).toBe("open-library-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Activepieces in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "activepieces");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/activepieces.svg");
  expect(app!.methods.length).toBe(1);
  expect(app!.methods[0]?.transport).toBe("mcp_remote");
  expect(app!.methods[0]?.auth).toBe("oauth");
  expect(app!.methods[0]?.oauthClientRegistration).toBe("dcr");
  expect(app!.agentInstructions?.id).toBe("activepieces-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Baserow in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "baserow");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/baserow.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]?.transport).toBe("rest_api");
  expect(app!.methods[0]?.defaults?.serverUrl).toBe("https://api.baserow.io");
  expect(app!.reviewedTools?.read).toHaveLength(3);
  expect(app!.reviewedTools?.write).toHaveLength(2);
  expect(app!.reviewedTools?.destructive).toEqual(["baserow_delete_row"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.agentInstructions?.id).toBe("baserow-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes NocoDB in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "nocodb");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/nocodb.png");
  expect(app!.methods.length).toBe(1);
  expect(app!.methods[0]?.transport).toBe("rest_api");
  expect(app!.methods[0]?.auth).toBe("api_key");
  expect(app!.reviewedTools?.read).toHaveLength(5);
  expect(app!.reviewedTools?.write).toHaveLength(2);
  expect(app!.reviewedTools?.destructive).toEqual(["nocodb_delete_record"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.agentInstructions?.id).toBe("nocodb-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Brandfetch in the app store with Allowed read defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "brandfetch");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/brandfetch.png");
  expect(app!.methods.length).toBe(1);
  expect(app!.methods[0]?.transport).toBe("rest_api");
  expect(app!.methods[0]?.auth).toBe("api_key");
  expect(app!.reviewedTools?.read).toHaveLength(4);
  expect(app!.reviewedTools?.write).toEqual([]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.agentInstructions?.id).toBe("brandfetch-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes NewsData.io in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "newsdata-io");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/newsdata-io.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]?.transport).toBe("rest_api");
  expect(app!.methods[0]?.defaults?.serverUrl).toBe("https://newsdata.io");
  expect(app!.reviewedTools?.read).toHaveLength(4);
  expect(app!.reviewedTools?.write).toHaveLength(0);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.agentInstructions?.id).toBe("newsdata-io-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes GNews in the app store with reviewed REST API key auth, reviewedTools, and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "gnews");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/gnews.png");
  expect(app!.methods.map((m) => m.key)).toEqual(["rest-api-key"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.read).toHaveLength(2);
  expect(app!.agentInstructions?.id).toBe("gnews-default-v1");
  expect(app!.agentInstructions?.version).toBe(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes IPGeolocation in the app store with Allowed read defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "ipgeolocation");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/ipgeolocation.png");
  expect(app!.methods.length).toBe(1);
  expect(app!.methods[0]?.transport).toBe("rest_api");
  expect(app!.methods[0]?.auth).toBe("api_key");
  expect(app!.reviewedTools?.read).toHaveLength(4);
  expect(app!.reviewedTools?.write).toEqual([]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.agentInstructions?.id).toBe("ipgeolocation-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes ExchangeRate-API in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "exchangerate-api");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/exchangerate-api.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]?.transport).toBe("rest_api");
  expect(app!.methods[0]?.defaults?.serverUrl).toBe("https://v6.exchangerate-api.com");
  expect(app!.reviewedTools?.read).toHaveLength(4);
  expect(app!.reviewedTools?.write).toHaveLength(0);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.agentInstructions?.id).toBe("exchangerate-api-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes AfterShip in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "aftership");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/aftership.png");
  expect(app!.methods.length).toBe(1);
  expect(app!.methods[0]?.transport).toBe("rest_api");
  expect(app!.methods[0]?.auth).toBe("api_key");
  expect(app!.reviewedTools?.read).toHaveLength(3);
  expect(app!.reviewedTools?.write).toHaveLength(2);
  expect(app!.reviewedTools?.destructive).toEqual(["aftership_delete_tracking"]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.agentInstructions?.id).toBe("aftership-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes ScreenshotOne in the app store with Allowed read defaults, reviewedTools, and agentInstructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "screenshotone");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/screenshotone.png");
  expect(app!.methods.map((method) => method.key)).toEqual(["api-key"]);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(app!.reviewedTools).toMatchObject({
    read: ["screenshotone_get_usage", "screenshotone_take", "screenshotone_extract_md"],
    write: [],
    destructive: [],
    unlisted: "write",
    quarantineNewEntries: true,
  });
  expect(app!.agentInstructions?.id).toBe("screenshotone-default-v1");
});

it("exposes Browserless in the app store with Allowed read defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "browserless");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/browserless.png");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Kickbox in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "kickbox");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/kickbox.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]?.transport).toBe("rest_api");
  expect(app!.methods[0]?.defaults?.serverUrl).toBe("https://api.kickbox.com");
  expect(app!.reviewedTools?.read).toHaveLength(3);
  expect(app!.reviewedTools?.write).toHaveLength(0);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.agentInstructions?.id).toBe("kickbox-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes CurrencyFreaks in the app store with Allowed read defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "currencyfreaks");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/currencyfreaks.png");
  expect(app!.methods.length).toBe(1);
  expect(app!.methods[0]?.transport).toBe("rest_api");
  expect(app!.methods[0]?.auth).toBe("api_key");
  expect(app!.reviewedTools?.read).toHaveLength(4);
  expect(app!.reviewedTools?.write).toEqual([]);
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.agentInstructions?.id).toBe("currencyfreaks-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Open PageRank in the app store with Allowed read defaults, reviewedTools, and agentInstructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "open-pagerank");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/open-pagerank.png");
  expect(app!.methods.map((method) => method.key)).toEqual(["api-key"]);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(app!.reviewedTools).toMatchObject({
    read: ["opr_get_domain_rank", "opr_bulk_domain_ranks"],
    write: [],
    destructive: [],
    unlisted: "write",
    quarantineNewEntries: true,
  });
  expect(app!.agentInstructions?.id).toBe("open-pagerank-default-v1");
});

it("exposes Pixabay in the app store with Allowed read defaults, reviewedTools, and agentInstructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "pixabay");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/pixabay.png");
  expect(app!.methods.map((method) => method.key)).toEqual(["api-key"]);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(app!.reviewedTools).toMatchObject({
    read: ["pixabay_search_images", "pixabay_get_image", "pixabay_search_videos", "pixabay_get_video"],
    write: [],
    destructive: [],
    unlisted: "write",
    quarantineNewEntries: true,
  });
  expect(app!.agentInstructions?.id).toBe("pixabay-default-v1");
});

it("exposes urlscan.io in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "urlscan");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/urlscan.png");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Cronitor in the app store with Allowed defaults and reviewed tools", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "cronitor");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/cronitor.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.reviewedTools).toEqual({
    reviewedAt: "2026-12-13",
    quarantineNewEntries: true,
    read: [
      "cronitor_list_monitors",
      "cronitor_get_monitor",
      "cronitor_list_issues",
      "cronitor_list_notification_templates",
    ],
    write: ["cronitor_upsert_monitor", "cronitor_pause_monitor"],
    destructive: ["cronitor_delete_monitor"],
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes ntfy in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "ntfy");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/ntfy.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]?.key).toBe("public-rest");
  expect(app!.methods[0]?.auth).toBe("none");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Fixer in the app store with Allowed read defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "fixer");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/fixer.svg");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Mediastack in the app store with Allowed read defaults and reviewed tools", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "mediastack");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/mediastack.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.reviewedTools).toEqual({
    reviewedAt: "2026-12-13",
    quarantineNewEntries: true,
    read: ["mediastack_search_news", "mediastack_list_sources"],
    write: [],
    destructive: [],
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes ipstack in the app store with Allowed read defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "ipstack");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/ipstack.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]?.key).toBe("api-key");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Numverify in the app store with Allowed read defaults, reviewedTools, and agentInstructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "apilayer-numverify");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/apilayer-numverify.png");
  expect(app!.methods.map((method) => method.key)).toEqual(["api-key"]);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(app!.reviewedTools).toMatchObject({
    read: ["numverify_validate_phone", "numverify_list_countries"],
    write: [],
    destructive: [],
    unlisted: "write",
    quarantineNewEntries: true,
  });
  expect(app!.agentInstructions?.id).toBe("apilayer-numverify-default-v1");
});

it("exposes Oh Dear in the app store with Allowed defaults and reviewed tools", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "oh-dear");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/oh-dear.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.reviewedTools).toEqual({
    reviewedAt: "2026-12-13",
    quarantineNewEntries: true,
    read: [
      "oh_dear_list_monitors",
      "oh_dear_get_monitor",
      "oh_dear_get_uptime",
      "oh_dear_get_downtime",
      "oh_dear_list_broken_links",
      "oh_dear_get_certificate_health",
      "oh_dear_list_status_pages",
    ],
    write: ["oh_dear_request_check_run", "oh_dear_snooze_check"],
    destructive: [],
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Mailboxlayer in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "mailboxlayer");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/mailboxlayer.svg");
  expect(app!.methods.length).toBeGreaterThanOrEqual(1);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes WhoisXML API in the app store with Allowed read defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "whoisxml");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/whoisxml.png");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/whoisxml-dark.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]?.key).toBe("api-key");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Urlbox in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "urlbox");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/urlbox.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]?.key).toBe("api-key");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Shodan in the app store with Allowed read defaults, reviewedTools, and agentInstructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "shodan");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/shodan.png");
  expect(app!.methods.map((method) => method.key)).toEqual(["api-key"]);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
  expect(app!.reviewedTools).toMatchObject({
    read: [
      "shodan_get_api_info",
      "shodan_dns_resolve",
      "shodan_dns_reverse",
      "shodan_list_ports",
      "shodan_list_protocols",
      "shodan_get_host",
    ],
    write: [],
    destructive: [],
    unlisted: "write",
    quarantineNewEntries: true,
  });
  expect(app!.agentInstructions?.id).toBe("shodan-default-v1");
});

it("exposes ImgBB in the app store with Allowed defaults and reviewed tools", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "imgbb");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/imgbb.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.reviewedTools).toEqual({
    reviewedAt: "2026-12-13",
    quarantineNewEntries: true,
    read: [],
    write: ["imgbb_upload_image_base64", "imgbb_upload_image_url"],
    destructive: [],
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Diffbot in the app store with Allowed read defaults and reviewed tools", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "diffbot");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/diffbot.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]?.transport).toBe("rest_api");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Wikipedia in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "wikipedia");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/wikipedia.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-public",
    transport: "rest_api",
    auth: "none",
    defaults: { serverUrl: "https://en.wikipedia.org" },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.reviewedTools?.read).toHaveLength(4);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Hacker News in the app store with Allowed read-only defaults and reviewedTools", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "hacker-news");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/hacker-news.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "public-api",
    transport: "rest_api",
    auth: "none",
    defaults: { serverUrl: "https://hn.algolia.com/api/v1" },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes World Bank in the app store with Allowed read defaults and reviewed tools", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "world-bank");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/world-bank.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]?.transport).toBe("rest_api");
  expect(app!.methods[0]?.auth).toBe("none");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Frankfurter in the app store with hosted MCP and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "frankfurter");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/frankfurter.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/frankfurter-dark.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]!.transport).toBe("mcp_remote");
  expect(app!.methods[0]!.auth).toBe("none");
  expect(app!.methods[0]!.defaults?.serverUrl).toBe("https://mcp.frankfurter.dev/");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toEqual(["convert", "get_rates", "list_currencies", "list_providers"]);
  expect(app!.agentInstructions?.id).toBe("frankfurter-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes OpenAlex in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "openalex");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/openalex.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-public",
    transport: "rest_api",
    auth: "none",
    defaults: { serverUrl: "https://api.openalex.org" },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.reviewedTools?.read).toHaveLength(5);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes npm Registry in the app store with Allowed read-only defaults and reviewedTools", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "npm-registry");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/npm-registry.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "public-api",
    transport: "rest_api",
    auth: "none",
    defaults: { serverUrl: "https://registry.npmjs.org" },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Open-Meteo in the app store with Allowed read defaults and reviewed tools", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "open-meteo");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/open-meteo.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]?.transport).toBe("rest_api");
  expect(app!.methods[0]?.auth).toBe("none");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes ScrapingAnt in the app store with Allowed read/write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "scrapingant");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/scrapingant.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.scrapingant.com/v2" },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.reviewedTools?.read).toHaveLength(4);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Geoapify in the app store with Allowed read-only defaults and reviewedTools", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "geoapify");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/geoapify.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.geoapify.com" },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Positionstack in the app store with Allowed read defaults and reviewed tools", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "positionstack");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/positionstack.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]?.transport).toBe("rest_api");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Crossref in the app store with public read-only REST and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "crossref");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/crossref.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]!.transport).toBe("rest_api");
  expect(app!.methods[0]!.auth).toBe("none");
  expect(app!.methods[0]!.defaults?.serverUrl).toBe("https://api.crossref.org");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toEqual([
    "crossref_get_work",
    "crossref_search_funders",
    "crossref_search_journals",
    "crossref_search_works",
  ]);
  expect(app!.agentInstructions?.id).toBe("crossref-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes OpenCage in the app store with Allowed read-only defaults and reviewedTools", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "opencage");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/opencage.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "api-key",
    transport: "rest_api",
    auth: "api_key",
    defaults: { serverUrl: "https://api.opencagedata.com/geocode/v1" },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Marketstack in the app store with API-key read-only REST and Allowed defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "marketstack");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/marketstack.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]!.transport).toBe("rest_api");
  expect(app!.methods[0]!.auth).toBe("api_key");
  expect(app!.methods[0]!.defaults?.serverUrl).toBe("https://api.marketstack.com");
  expect(app!.reviewedTools?.quarantineNewEntries).toBe(true);
  expect(app!.reviewedTools?.unlisted).toBe("write");
  expect(app!.reviewedTools?.read).toEqual([
    "marketstack_get_eod",
    "marketstack_get_latest_eod",
    "marketstack_list_exchanges",
    "marketstack_list_tickers",
  ]);
  expect(app!.agentInstructions?.id).toBe("marketstack-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({ access: "all_agents", askFirstRiskLevels: [] });
});

it("exposes Lovable in the app store with hosted MCP OAuth (CIMD/DCR + customer fallback), reviewed tools, and Ask-first write/destructive defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "lovable");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/lovable.svg");
  expect(app!.docsUrl).toBe("https://docs.lovable.dev/integrations/lovable-mcp-server");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr", "customer"],
    grantKinds: ["user"],
    riskTier: "S4",
    defaults: {
      serverUrl: "https://mcp.lovable.dev",
      discoveryUrl: "https://mcp.lovable.dev/.well-known/oauth-protected-resource",
      authorizationEndpoint: "https://lovable.dev/oauth/authorize",
      tokenEndpoint: "https://lovable.dev/oauth/token",
      scopesHint: [
        "offline",
        "projects:read",
        "projects:write",
        "workspaces:read",
        "workspaces:write",
        "lovable:mcp",
      ],
    },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.reviewedTools?.read).toEqual(
    expect.arrayContaining(["list_workspaces", "list_projects", "get_project", "read_file", "get_diff"]),
  );
  expect(app!.reviewedTools?.write).toEqual(
    expect.arrayContaining(["create_project", "send_message", "deploy_project", "remix_project"]),
  );
  expect(app!.reviewedTools?.destructive).toEqual(
    expect.arrayContaining(["delete_workspace_skill", "query_database"]),
  );
  expect(app!.agentInstructions?.id).toBe("lovable-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({
    access: "all_agents",
    askFirstRiskLevels: ["write", "destructive"],
  });
});

it("exposes Greptile in the app store with a default REST API v1 review method, hosted MCP OAuth (DCR) and API key methods, reviewed tools, and Ask-first write/destructive defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "greptile");
  expect(app).toBeDefined();
  expect(app!.branding?.logoUrl).toBe("/brands/apps/greptile.svg");
  expect(app!.docsUrl).toBe("https://www.greptile.com/docs/api-reference/run-a-review");
  expect(app!.methods.map((method) => method.key)).toEqual(["rest-api-key", "mcp-oauth", "mcp-api-key"]);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    ownershipModes: ["customer"],
    defaults: { serverUrl: "https://api.greptile.com/v1" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(app!.methods[1]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr"],
    grantKinds: ["user"],
    defaults: {
      serverUrl: "https://api.greptile.com/mcp",
      discoveryUrl: "https://api.greptile.com/.well-known/oauth-protected-resource",
      scopesHint: ["read", "write", "offline_access"],
    },
  });
  expect(app!.methods[2]).toMatchObject({
    key: "mcp-api-key",
    transport: "mcp_remote",
    auth: "api_key",
    ownershipModes: ["customer"],
    defaults: { serverUrl: "https://api.greptile.com/mcp" },
    keyPlacement: { location: "header", name: "Authorization", prefix: "Bearer " },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.reviewedTools?.read).toHaveLength(30);
  expect(app!.reviewedTools?.read).toEqual(
    expect.arrayContaining([
      "get_me",
      "list_repositories",
      "list_findings",
      "search_knowledge_base",
      "greptile_whoami",
      "greptile_get_code_review",
      "greptile_list_findings",
    ]),
  );
  expect(app!.reviewedTools?.write).toEqual(["create_custom_rule", "create_invitation", "greptile_create_code_review"]);
  expect(app!.reviewedTools?.destructive).toEqual(
    expect.arrayContaining(["create_code_review", "update_review_settings", "delete_custom_rule"]),
  );
  expect(app!.agentInstructions?.id).toBe("greptile-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({
    access: "all_agents",
    askFirstRiskLevels: ["write", "destructive"],
  });
});

it("exposes Gamma in the app store with hosted MCP OAuth DCR and API key methods", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "gamma");
  expect(app).toBeDefined();
  expect(app!.categories[0]).toBe("content");
  expect(app!.branding?.logoUrl).toBe("/brands/apps/gamma.png");
  expect(app!.methods).toHaveLength(2);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr", "customer"],
    grantKinds: ["user"],
    defaults: {
      serverUrl: "https://mcp.gamma.app/mcp",
      discoveryUrl: "https://mcp.gamma.app/.well-known/oauth-protected-resource",
      authorizationEndpoint: "https://auth.gamma.app/oauth/authorize",
      tokenEndpoint: "https://auth.gamma.app/oauth/token",
      scopesHint: ["generate", "gamma:read"],
    },
  });
  expect(app!.methods[1]).toMatchObject({
    key: "mcp-api-key",
    transport: "mcp_remote",
    auth: "api_key",
    ownershipModes: ["customer"],
    defaults: { serverUrl: "https://mcp.gamma.app/mcp" },
    keyPlacement: { location: "header", name: "X-API-KEY", prefix: null },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.agentInstructions?.id).toBe("gamma-default-v1");
});

it("exposes TinyFish in the app store with hosted MCP OAuth DCR and API key methods", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "tinyfish");
  expect(app).toBeDefined();
  expect(app!.categories[0]).toBe("ai");
  expect(app!.branding?.logoUrl).toBe("/brands/apps/tinyfish.png");
  expect(app!.methods).toHaveLength(2);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr"],
    grantKinds: ["user"],
    defaults: {
      serverUrl: "https://agent.tinyfish.ai/mcp",
      discoveryUrl: "https://agent.tinyfish.ai/.well-known/oauth-protected-resource/mcp",
      authorizationEndpoint: "https://clerk.tinyfish.ai/oauth/authorize",
      tokenEndpoint: "https://clerk.tinyfish.ai/oauth/token",
      scopesHint: ["openid", "profile", "email", "offline_access"],
      mcpSessionRequired: true,
    },
  });
  expect(app!.methods[1]).toMatchObject({
    key: "mcp-api-key",
    transport: "mcp_remote",
    auth: "api_key",
    ownershipModes: ["customer"],
    defaults: { serverUrl: "https://agent.tinyfish.ai/mcp", mcpSessionRequired: true },
    keyPlacement: { location: "header", name: "X-API-Key", prefix: null },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.reviewedTools?.read).toHaveLength(19);
  expect(app!.reviewedTools?.write).toHaveLength(12);
  expect(app!.reviewedTools?.destructive).toHaveLength(12);
  expect(app!.agentInstructions?.id).toBe("tinyfish-default-v1");
});

it("exposes vidIQ in the app store with hosted MCP OAuth DCR and CIMD", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "vidiq");
  expect(app).toBeDefined();
  expect(app!.categories[0]).toBe("analytics");
  expect(app!.branding?.logoUrl).toBe("/brands/apps/vidiq.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr"],
    grantKinds: ["user"],
    defaults: {
      serverUrl: "https://mcp.vidiq.com/mcp",
      discoveryUrl: "https://mcp.vidiq.com/.well-known/oauth-protected-resource",
      authorizationEndpoint: "https://mcp.vidiq.com/mcp/authorize",
      tokenEndpoint: "https://mcp.vidiq.com/mcp/token",
      scopesHint: ["api"],
    },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.agentInstructions?.id).toBe("vidiq-default-v1");
});

it("exposes Replit in the app store with hosted MCP OAuth DCR", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "replit");
  expect(app).toBeDefined();
  expect(app!.categories[0]).toBe("developer");
  expect(app!.branding?.logoUrl).toBe("/brands/apps/replit.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr"],
    grantKinds: ["user"],
    defaults: {
      serverUrl: "https://mcp.replit.com/server/mcp",
      discoveryUrl: "https://mcp.replit.com/.well-known/oauth-protected-resource/server/mcp",
      authorizationEndpoint: "https://replit.com/oidc/auth",
      tokenEndpoint: "https://replit.com/oidc/token",
      scopesHint: ["apps:read", "apps:write", "offline_access"],
    },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.agentInstructions?.id).toBe("replit-default-v1");
});

it("exposes Descript in the app store with hosted MCP OAuth (DCR), reviewed tools, and agent instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "descript");
  expect(app).toBeDefined();
  expect(app!.categories[0]).toBe("content");
  expect(app!.branding?.logoUrl).toBe("/brands/apps/descript.svg");
  expect(app!.docsUrl).toBe("https://www.descript.com/api");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr"],
    grantKinds: ["user"],
    riskTier: "S3",
    defaults: {
      serverUrl: "https://api.descript.com/v2/mcp",
      discoveryUrl: "https://api.descript.com/.well-known/oauth-protected-resource/v2/mcp",
      authorizationEndpoint: "https://web.descript.com/authorize",
      tokenEndpoint: "https://auth.descript.com/v1/oauth2/token",
      scopesHint: [
        "openid",
        "profile",
        "offline_access",
        "mcp:call_tool",
        "mcp:full_access",
      ],
    },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.reviewedTools?.read).toEqual(
    expect.arrayContaining(["search_drive", "list_projects", "get_project", "wait_for_job"]),
  );
  expect(app!.reviewedTools?.write).toEqual(
    expect.arrayContaining(["import_media", "prompt_project_agent", "publish_project", "export_transcript"]),
  );
  expect(app!.agentInstructions?.id).toBe("descript-default-v1");
});

it("exposes Creative Claw in the app store with hosted MCP OAuth (Clerk DCR, profile+email scopes only), reviewed tools, and agent instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "creative-claw");
  expect(app).toBeDefined();
  expect(app!.categories[0]).toBe("content");
  expect(app!.branding?.logoUrl).toBe("/brands/apps/creative-claw.png");
  expect(app!.docsUrl).toBe("https://creativeclaw.co/developers/");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr"],
    grantKinds: ["user"],
    riskTier: "S4",
    defaults: {
      serverUrl: "https://app.creativeclaw.co/mcp",
      discoveryUrl: "https://app.creativeclaw.co/.well-known/oauth-protected-resource/mcp",
      authorizationEndpoint: "https://clerk.creativeclaw.co/oauth/authorize",
      tokenEndpoint: "https://clerk.creativeclaw.co/oauth/token",
      scopesHint: ["profile", "email"],
    },
  });
  expect(app!.methods[0].defaults?.scopesHint).not.toContain("openid");
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.reviewedTools?.read).toEqual(
    expect.arrayContaining(["list_models", "get_model_params", "check_job", "get_credits_balance", "search_assets"]),
  );
  expect(app!.reviewedTools?.write).toEqual(
    expect.arrayContaining(["generate_image", "generate_video", "generate_speech", "assemble_film"]),
  );
  expect(app!.reviewedTools?.destructive).toEqual(
    expect.arrayContaining(["delete_character", "delete_theme", "delete_asset", "purchase_credits"]),
  );
  expect(app!.agentInstructions?.id).toBe("creative-claw-default-v1");
});

it("exposes MagicPath in the app store with hosted MCP OAuth (DCR via path PRM), reviewed tools, and agent instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "magicpath");
  expect(app).toBeDefined();
  expect(app!.categories[0]).toBe("content");
  expect(app!.branding?.logoUrl).toBe("/brands/apps/magicpath.png");
  expect(app!.docsUrl).toBe("https://github.com/MagicPathAI/magicpath-agent-plugin");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr"],
    grantKinds: ["user"],
    riskTier: "S3",
    defaults: {
      serverUrl: "https://api.magicpath.ai/mcp",
      discoveryUrl: "https://api.magicpath.ai/.well-known/oauth-protected-resource/mcp",
      authorizationEndpoint: "https://api.magicpath.ai/authorize",
      tokenEndpoint: "https://api.magicpath.ai/token",
      scopesHint: ["magicpath:read", "magicpath:write"],
    },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.reviewedTools?.read).toEqual(["get_context"]);
  expect(app!.agentInstructions?.id).toBe("magicpath-default-v1");
});

it("exposes Suno in the app store with hosted MCP OAuth (DCR), reviewed tools, and Ask-first write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "suno");
  expect(app).toBeDefined();
  expect(app!.categories[0]).toBe("content");
  expect(app!.branding?.logoUrl).toBe("/brands/apps/suno.svg");
  expect(app!.branding?.darkLogoUrl).toBe("/brands/apps/suno-dark.svg");
  expect(app!.methods.map((method) => method.key)).toEqual(["mcp-oauth"]);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr"],
    grantKinds: ["user"],
    defaults: {
      serverUrl: "https://api.suno.com/mcp",
      discoveryUrl: "https://api.suno.com/.well-known/oauth-protected-resource/mcp",
      scopesHint: [
        "api:v0",
        "credits:spend",
        "download",
        "library:read",
        "library:search",
        "library:write",
        "offline_access",
        "profile:read",
      ],
    },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.agentInstructions?.id).toBe("suno-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({
    access: "all_agents",
    askFirstRiskLevels: [],
  });
});

it("exposes Adspirer in the app store with hosted MCP OAuth (DCR), reviewed tools, and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "adspirer");
  expect(app).toBeDefined();
  expect(app!.categories[0]).toBe("analytics");
  expect(app!.branding?.logoUrl).toBe("/brands/apps/adspirer.svg");
  expect(app!.methods.map((method) => method.key)).toEqual(["mcp-oauth"]);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr"],
    grantKinds: ["user"],
    defaults: {
      serverUrl: "https://mcp.adspirer.com/mcp",
      discoveryUrl: "https://mcp.adspirer.com/.well-known/oauth-protected-resource/mcp",
      scopesHint: [
        "openid",
        "profile",
        "email",
        "mcp.full",
        "campaigns:read",
        "campaigns:write",
        "performance:read",
        "accounts:read",
      ],
    },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.agentInstructions?.id).toBe("adspirer-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({
    access: "all_agents",
    askFirstRiskLevels: [],
  });
});

it("exposes Adobe Creative Cloud in the app store with hosted MCP OAuth (DCR), reviewed tools, and Track D instructions", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "adobe-creative-cloud");
  expect(app).toBeDefined();
  expect(app!.categories[0]).toBe("content");
  expect(app!.branding?.logoUrl).toBe("/brands/apps/adobe-creative-cloud.png");
  expect(app!.methods.map((method) => method.key)).toEqual(["mcp-oauth"]);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr"],
    grantKinds: ["user"],
    defaults: {
      serverUrl: "https://adobe-creativity.adobe.io/mcp",
      discoveryUrl: "https://adobe-creativity.adobe.io/.well-known/oauth-protected-resource/mcp",
      scopesHint: [
        "openid",
        "AdobeID",
        "offline_access",
        "llm.assets.manage",
        "llm.assets.upload",
      ],
    },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.agentInstructions?.id).toBe("adobe-creative-cloud-default-v1");
  expect(recommendedDefaultsForApp(app!)).toEqual({
    access: "all_agents",
    askFirstRiskLevels: [],
  });
});

it("includes Hightouch as a governed REST API v1 connector", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "hightouch");
  expect(app).toBeDefined();
  expect(app!.categories).toEqual(["data", "analytics"]);
  expect(app!.branding?.logoUrl).toBe("/brands/apps/hightouch.svg");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "rest-api-key",
    transport: "rest_api",
    auth: "api_key",
    ownershipModes: ["customer"],
    riskTier: "S2",
    defaults: {
      serverUrl: "https://api.hightouch.com/api/v1",
    },
    keyPlacement: {
      location: "header",
      name: "Authorization",
      prefix: "Bearer ",
    },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.reviewedTools?.read).toHaveLength(6);
  expect(app!.reviewedTools?.write).toEqual(["hightouch_trigger_sync"]);
  expect(app!.reviewedTools?.destructive).toEqual([]);
  expect(app!.agentInstructions?.id).toBe("hightouch-default-v1");
});

it("includes ActiveCampaign as a hosted MCP OAuth DCR connector", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "activecampaign");
  expect(app).toBeDefined();
  expect(app!.categories).toEqual(["communication", "productivity"]);
  expect(app!.branding?.logoUrl).toBe("/brands/apps/activecampaign.png");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    oauthClientRegistration: "dcr",
    ownershipModes: ["dcr"],
    riskTier: "S3",
    defaults: {
      serverUrl: "https://mcp.app-us1.com/http",
      discoveryUrl: "https://mcp.app-us1.com/.well-known/oauth-protected-resource",
      authorizationEndpoint: "https://mcp.app-us1.com/authorize",
      tokenEndpoint: "https://mcp.app-us1.com/oauth/token",
      scopesHint: ["org:read", "project:write", "team:write", "event:write"],
    },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.reviewedTools?.read).toEqual(
    expect.arrayContaining(["list_contacts", "list_campaigns", "list_automations", "list_deals"]),
  );
  expect(app!.reviewedTools?.write).toEqual(
    expect.arrayContaining(["create_or_update_contact", "generate_campaign", "create_deal"]),
  );
  expect(app!.agentInstructions?.id).toBe("activecampaign-default-v1");
});

it("includes Supermetrics as a hosted MCP OAuth DCR and API key connector", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "supermetrics");
  expect(app).toBeDefined();
  expect(app!.categories).toEqual(["analytics", "data"]);
  expect(app!.branding?.logoUrl).toBe("/brands/apps/supermetrics.png");
  expect(app!.methods.map((method) => method.key)).toEqual(["mcp-oauth", "mcp-api-key"]);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    oauthClientRegistration: "dcr",
    ownershipModes: ["dcr"],
    riskTier: "S3",
    defaults: {
      serverUrl: "https://mcp.supermetrics.com/mcp",
      discoveryUrl: "https://mcp.supermetrics.com/.well-known/oauth-protected-resource/mcp",
      authorizationEndpoint: "https://api.supermetrics.com/oauth/authorize",
      tokenEndpoint: "https://api.supermetrics.com/oauth/token",
    },
  });
  expect(app!.methods[1]).toMatchObject({
    key: "mcp-api-key",
    transport: "mcp_remote",
    auth: "api_key",
    ownershipModes: ["customer"],
    defaults: {
      serverUrl: "https://mcp.supermetrics.com/mcp",
    },
    keyPlacement: {
      location: "header",
      name: "Authorization",
      prefix: "Bearer ",
    },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.reviewedTools?.read).toHaveLength(18);
  expect(app!.reviewedTools?.write).toHaveLength(12);
  expect(app!.agentInstructions?.id).toBe("supermetrics-default-v1");
});

it("assigns at least one discovery category to every store-visible app definition", () => {
  const uncategorized = APP_STORE_DEFINITIONS
    .filter((app) => !Array.isArray(app.categories) || app.categories.length === 0)
    .map((app) => app.slug);
  expect(uncategorized).toEqual([]);
});

it("includes Higgsfield as a hosted MCP OAuth DCR connector", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "higgsfield");
  expect(app).toBeDefined();
  expect(app!.categories).toEqual(["content", "ai"]);
  expect(app!.branding?.logoUrl).toBe("/brands/apps/higgsfield.png");
  expect(getAppDefinitionForUrl("https://mcp.higgsfield.ai/mcp")?.slug).toBe("higgsfield");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr"],
    grantKinds: ["user"],
    riskTier: "S4",
    defaults: {
      serverUrl: "https://mcp.higgsfield.ai/mcp",
      discoveryUrl: "https://mcp.higgsfield.ai/.well-known/oauth-protected-resource/mcp",
      scopesHint: ["openid", "email", "offline_access"],
    },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.agentInstructions?.id).toBe("higgsfield-default-v1");
});

it("includes X as a hosted MCP connector with Customer OAuth and Bearer Token methods", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "x");
  expect(app).toBeDefined();
  expect(app!.categories).toEqual(["communication", "content"]);
  expect(app!.branding).toMatchObject({
    logoUrl: "/brands/apps/x.svg",
    darkLogoUrl: "/brands/apps/x-dark.svg",
  });
  expect(getAppDefinitionForUrl("https://api.x.com/mcp")?.slug).toBe("x");
  expect(app!.methods.map((method) => method.key)).toEqual([
    "customer-read-oauth",
    "customer-write-oauth",
    "mcp-bearer-token",
  ]);
  expect(app!.methods[0]).toMatchObject({
    key: "customer-read-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["customer"],
    grantKinds: ["user"],
    riskTier: "S4",
    capabilityProfile: { key: "read" },
    defaults: {
      serverUrl: "https://api.x.com/mcp",
      discoveryUrl: "https://api.x.com/.well-known/oauth-protected-resource",
      authorizationEndpoint: "https://x.com/i/oauth2/authorize",
      tokenEndpoint: "https://api.x.com/2/oauth2/token",
      scopesHint: [
        "tweet.read",
        "users.read",
        "bookmark.read",
        "follows.read",
        "like.read",
        "list.read",
        "offline.access",
      ],
    },
  });
  expect(app!.methods[1]).toMatchObject({
    key: "customer-write-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["customer"],
    grantKinds: ["user"],
    riskTier: "S4",
    capabilityProfile: { key: "write" },
    defaults: {
      serverUrl: "https://api.x.com/mcp",
      discoveryUrl: "https://api.x.com/.well-known/oauth-protected-resource",
      authorizationEndpoint: "https://x.com/i/oauth2/authorize",
      tokenEndpoint: "https://api.x.com/2/oauth2/token",
    },
  });
  expect(app!.methods[2]).toMatchObject({
    key: "mcp-bearer-token",
    transport: "mcp_remote",
    auth: "api_key",
    ownershipModes: ["customer"],
    grantKinds: ["organization", "user"],
    riskTier: "S3",
    capabilityProfile: { key: "read" },
    defaults: {
      serverUrl: "https://api.x.com/mcp",
    },
    keyPlacement: {
      location: "header",
      name: "Authorization",
      prefix: "Bearer ",
    },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.agentInstructions?.id).toBe("x-default-v1");
});

it("includes OpenClips as a hosted MCP OAuth connector with reviewed tools and Ask-first write defaults", () => {
  const app = APP_STORE_DEFINITIONS.find((entry) => entry.slug === "openclips");
  expect(app).toBeDefined();
  expect(app!.categories).toEqual(["content", "ai"]);
  expect(app!.branding?.logoUrl).toBe("/brands/apps/openclips.svg");
  expect(app!.docsUrl).toBe("https://openclips.ai/mcp");
  expect(app!.redirectConstraints).toBe("https-or-loopback-http");
  expect(getAppDefinitionForUrl("https://mcp.openclips.ai")?.slug).toBe("openclips");
  expect(getAppDefinitionForUrl("https://mcp.openclips.ai/mcp")?.slug).toBe("openclips");
  expect(getAppDefinitionForUrl("https://openclips.ai/mcp")?.slug).toBe("openclips");
  expect(app!.methods).toHaveLength(1);
  expect(app!.methods[0]).toMatchObject({
    key: "mcp-oauth",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr", "customer"],
    grantKinds: ["user"],
    riskTier: "S4",
    capabilityProfile: { key: "write" },
    defaults: {
      serverUrl: "https://mcp.openclips.ai",
      discoveryUrl: "https://mcp.openclips.ai/.well-known/oauth-protected-resource",
      authorizationEndpoint: "https://mcp.openclips.ai/authorize",
      tokenEndpoint: "https://mcp.openclips.ai/token",
      scopesHint: ["mcp"],
    },
  });
  expect(app!.reviewedTools).toMatchObject({
    quarantineNewEntries: true,
    unlisted: "write",
  });
  expect(app!.reviewedTools?.read).toContain("preview_cost");
  expect(app!.reviewedTools?.read).toHaveLength(13);
  expect(app!.reviewedTools?.write).toEqual([
    "generate_marketplace_image",
    "generate_marketplace_video",
  ]);
  expect(app!.reviewedTools?.destructive).toEqual(["call_api"]);
  expect(recommendedDefaultsForApp(app!, "mcp-oauth")).toEqual({
    access: "all_agents",
    askFirstRiskLevels: ["write", "destructive"],
  });
  expect(app!.agentInstructions?.id).toBe("openclips-default-v1");
  expect(app!.agentInstructions?.text).toContain("preview_cost");
});
