import { APP_STORE_DEFINITIONS, aiConnectionRouterAppDefinition, aiProviderPluginAppDefinition, appSupportsCatalogSetup, pluginAppSlug } from "@paperclipai/shared";
import { describe, expect, it } from "vitest";
import { resolveKnownAppSlugHref } from "./AppSlugRedirect";
import { microsoftTeamsChatConnectHref } from "./AppsConnect";
import {
  MCP_DIRECT_OAUTH_CONNECT_SLUGS,
  appSourceConnectHref,
  appSourceResumeHref,
  canEnterAppsConnect,
  isMcpDirectOAuthConnectSlug,
  resolveAppsConnectRouteKey,
  vercelConnectSourceHref,
} from "./app-connect-policy";

describe("app connect policy", () => {
  it("admits a saved AI login handoff without a catalog source", () => {
    expect(canEnterAppsConnect(new URLSearchParams("aiLogin=saved-login"))).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("aiLogin="))).toBe(false);
    expect(canEnterAppsConnect(new URLSearchParams("aiLogin=%20"))).toBe(false);
  });

  it("derives automatic OAuth entry points from app capabilities", () => {
    expect(MCP_DIRECT_OAUTH_CONNECT_SLUGS).toEqual(expect.arrayContaining(["jira", "notion", "sentry"]));
    expect(isMcpDirectOAuthConnectSlug("notion")).toBe(true);
    expect(isMcpDirectOAuthConnectSlug("jira")).toBe(true);
    // Asana and GitHub need an available Paperclip-managed profile for
    // one-click sign-in. The static catalog defaults to their custom-app path.
    expect(isMcpDirectOAuthConnectSlug("asana")).toBe(false);
    expect(isMcpDirectOAuthConnectSlug("github")).toBe(false);
    // Slack requires a customer-registered OAuth client.
    expect(isMcpDirectOAuthConnectSlug("slack")).toBe(false);
    expect(isMcpDirectOAuthConnectSlug(null)).toBe(false);
  });

  it("admits every capability-backed catalog deep link", () => {
    expect(canEnterAppsConnect(new URLSearchParams("source=notion"))).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("source=jira"))).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("source=asana"))).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("source=github"))).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("source=context7"))).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("source=zapier"))).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("source=unknown"))).toBe(false);
    expect(canEnterAppsConnect(new URLSearchParams("source=model-provider"))).toBe(false);
    for (const source of ["responses-api", "messages-api", "chat-completions-api", "bedrock", "local", "antigravity", "google", "google-ai", "openrouter"]) {
      expect(canEnterAppsConnect(new URLSearchParams({ source })), source).toBe(true);
    }
    expect(canEnterAppsConnect(new URLSearchParams("byo=1"))).toBe(false);
    expect(canEnterAppsConnect(new URLSearchParams("byo=1&source=zapier"))).toBe(false);
  });

  it("keeps only exact custom MCP reconnects on the legacy BYO query contract", () => {
    expect(canEnterAppsConnect(new URLSearchParams(
      "byo=1&reconnect=connection-1&applicationId=application-1&link=https%3A%2F%2Fmcp.example.com",
    ))).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams(
      "byo=1&reconnect=connection-1&applicationId=application-1",
    ))).toBe(false);
  });

  it("preserves supported Slack tool setup and exact known-provider reconnects", () => {
    // Slack's current customer-owned OAuth tool method supports catalog setup.
    expect(canEnterAppsConnect(new URLSearchParams("source=slack"))).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("source=slack&reconnect=connection-1"))).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("source=unknown&reconnect=connection-1"))).toBe(false);
  });

  it("admits hidden providers only for known-provider retained setup routes", () => {
    expect(canEnterAppsConnect(new URLSearchParams("source=monday"))).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("source=clickup"))).toBe(false);
    expect(canEnterAppsConnect(new URLSearchParams("source=clickup&resume=connection-1"))).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("source=clickup&reconnect=connection-1"))).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("source=unknown&resume=connection-1"))).toBe(false);
  });

  it("builds a generic source deep link", () => {
    expect(appSourceConnectHref("notion")).toBe("/apps/connect?source=notion");
    expect(appSourceConnectHref("notion", "intent-1"))
      .toBe("/apps/connect?source=notion&intent=intent-1");
    expect(appSourceResumeHref("notion", "11111111-1111-4111-8111-111111111111")).toBe(
      "/apps/connect?source=notion&resume=11111111-1111-4111-8111-111111111111",
    );
    expect(vercelConnectSourceHref()).toBe("/apps/vercel-connect");
    expect(vercelConnectSourceHref("notion")).toBe("/apps/vercel-connect?source=notion");
  });

  it("lets installed router connectors reach host catalog validation", () => {
    const pool = aiConnectionRouterAppDefinition("example.pool", { name: "AI connection pool", description: "Use saved connections" });
    const params = new URL(appSourceConnectHref(pool.slug), "http://paperclip.test").searchParams;
    expect(canEnterAppsConnect(params)).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("source=ai-router-invalid"))).toBe(false);
    expect(canEnterAppsConnect(new URLSearchParams("source=ai-router-1"))).toBe(false);
  });

  it("lets installed AI provider plugins reach host catalog validation", () => {
    const provider = aiProviderPluginAppDefinition("example.ai-provider", {
      name: "Example AI",
      description: "Managed AI provider",
      protocol: "chat",
    });
    const params = new URL(appSourceConnectHref(provider.slug), "http://paperclip.test").searchParams;
    expect(canEnterAppsConnect(params)).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("source=ai-provider-invalid"))).toBe(false);
    expect(canEnterAppsConnect(new URLSearchParams("source=ai-provider-1"))).toBe(false);
  });

  it("lets plugin-provided connectors reach host catalog validation", () => {
    const slug = pluginAppSlug("example.meetings", "circleback");
    expect(canEnterAppsConnect(new URL(appSourceConnectHref(slug), "http://paperclip.test").searchParams)).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("source=plugin-zz-circleback"))).toBe(false);
  });

  it("routes every capability-backed catalog definition through its source deep link", () => {
    const connectableApps = APP_STORE_DEFINITIONS.filter(appSupportsCatalogSetup);

    expect(connectableApps.length).toBeGreaterThan(0);
    for (const app of connectableApps) {
      const href = appSourceConnectHref(app.slug);
      const searchParams = new URL(href, "http://paperclip.test").searchParams;

      expect(
        canEnterAppsConnect(searchParams, {
          chatConnectorsEnabled: true,
          microsoftTeamsBotEnabled: true,
        }),
        app.slug,
      ).toBe(true);
      expect(resolveAppsConnectRouteKey({ sourceSlug: searchParams.get("source") }), app.slug).toBe(app.slug);
    }
  });

  it("preserves explicit route precedence while accepting every authentication mode", () => {
    expect(resolveAppsConnectRouteKey({ serviceSlug: "jira", appKey: "asana", sourceSlug: "mem0" })).toBe("jira");
    expect(resolveAppsConnectRouteKey({ appKey: "asana", sourceSlug: "mem0" })).toBe("asana");
    expect(resolveAppsConnectRouteKey({ sourceSlug: "mem0" })).toBe("mem0");
    expect(resolveAppsConnectRouteKey({ sourceSlug: "context7" })).toBe("context7");
    expect(resolveAppsConnectRouteKey({ sourceSlug: "supabase" })).toBe("supabase");
    expect(resolveAppsConnectRouteKey({})).toBeUndefined();
  });

  it("admits the GitHub bot without experimental chat flags and keeps tools available", () => {
    const bot = new URLSearchParams("source=github-code-review-bot");
    expect(canEnterAppsConnect(bot)).toBe(true);
    expect(canEnterAppsConnect(bot, { chatConnectorsEnabled: false })).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("source=discord"))).toBe(false);
    expect(canEnterAppsConnect(new URLSearchParams("source=github"))).toBe(true);
  });
  it("retains GitHub tools, GitHub review bots, AgentMail, and Speko while denying chat-only deep links when chat connectors are disabled", () => {
    expect(canEnterAppsConnect(new URLSearchParams("source=github"))).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("source=github-code-review-bot"))).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("source=agentmail"))).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("source=speko"))).toBe(true);
    expect(canEnterAppsConnect(new URLSearchParams("source=slack"))).toBe(true);
    for (const source of ["slackbot", "discord", "telegram", "imessage-photon"]) {
      expect(canEnterAppsConnect(new URLSearchParams({ source })), source).toBe(false);
      expect(canEnterAppsConnect(new URLSearchParams({ source, reconnect: "connection-1" })), source).toBe(false);
      expect(canEnterAppsConnect(new URLSearchParams({ source }), { chatConnectorsEnabled: true }), source).toBe(true);
    }
  });

  it("gates Microsoft Teams Bot exclusively on microsoftTeamsBotEnabled including legacy microsoft-teams deep links", () => {
    expect(resolveAppsConnectRouteKey({ sourceSlug: "microsoft-teams" })).toBe("microsoft-teams-bot");
    expect(resolveAppsConnectRouteKey({ sourceSlug: "microsoft-teams-bot" })).toBe("microsoft-teams-bot");

    for (const source of ["microsoft-teams-bot", "microsoft-teams"]) {
      expect(canEnterAppsConnect(new URLSearchParams({ source })), source).toBe(false);
      expect(
        canEnterAppsConnect(new URLSearchParams({ source }), {
          chatConnectorsEnabled: true,
          microsoftTeamsBotEnabled: false,
        }),
        source,
      ).toBe(false);
      expect(
        canEnterAppsConnect(new URLSearchParams({ source, reconnect: "connection-1" }), {
          chatConnectorsEnabled: true,
          microsoftTeamsBotEnabled: false,
        }),
        source,
      ).toBe(false);
      expect(
        canEnterAppsConnect(new URLSearchParams({ source, resume: "connection-1" }), {
          chatConnectorsEnabled: true,
          microsoftTeamsBotEnabled: false,
        }),
        source,
      ).toBe(false);
      expect(
        canEnterAppsConnect(new URLSearchParams({ source }), {
          chatConnectorsEnabled: false,
          microsoftTeamsBotEnabled: true,
        }),
        source,
      ).toBe(true);
    }

    expect(
      microsoftTeamsChatConnectHref(
        "microsoft-teams",
        new URLSearchParams("source=microsoft-teams&agentId=agent-1&intent=intent-1"),
      ),
    ).toBe("/apps/chat/connect?agentId=agent-1&intent=intent-1&provider=microsoft-teams&purpose=chat");
    expect(
      microsoftTeamsChatConnectHref(
        "microsoft-teams-bot",
        new URLSearchParams("source=microsoft-teams-bot&resume=endpoint-1"),
      ),
    ).toBe("/apps/chat/connect?resume=endpoint-1&provider=microsoft-teams&purpose=chat");
    expect(microsoftTeamsChatConnectHref("slack", new URLSearchParams("source=slack"))).toBeNull();
    expect(resolveKnownAppSlugHref("microsoft-teams")).toBe("/apps/plugin/gallery%3Amicrosoft-teams-bot");
    expect(resolveKnownAppSlugHref("microsoft-teams-bot")).toBe("/apps/plugin/gallery%3Amicrosoft-teams-bot");
  });
});
