import { describe, expect, it } from "vitest";
import { getConnectableAppDefinition } from "./app-definitions.js";
import {
  chatProviderExperimentalFeatureKey,
  isChatProviderEnabled,
  isConnectorFeatureEnabled,
  nativeConnectorRequiresCustomerOAuthApp,
  nativeConnectorYieldsToAggregators,
} from "./connector-availability.js";
import { appDefinitionSchema } from "./validators/app-definition.js";
import { instanceExperimentalSettingsSchema } from "./validators/instance.js";

describe("connector availability", () => {
  const ordinary = getConnectableAppDefinition("notion")!;
  const gated = { ...ordinary, slug: "private-research", name: "Private Research", experimentalFeatureKey: "enableGrokBot" as const };

  it("honors feature metadata for an arbitrary connector and leaves ungated connectors alone", () => {
    for (const settings of [undefined, null, {}, { enableGrokBot: false }]) {
      expect(isConnectorFeatureEnabled(gated, settings)).toBe(false);
      expect(isConnectorFeatureEnabled(ordinary, settings)).toBe(true);
    }
    expect(isConnectorFeatureEnabled(gated, { enablePaperclipNotebook: true })).toBe(false);
    expect(isConnectorFeatureEnabled(gated, { enableGrokBot: true })).toBe(true);
  });

  it("validates the feature key and declares Notebook's hidden rollout in its manifest", () => {
    expect(appDefinitionSchema.parse(gated).experimentalFeatureKey).toBe("enableGrokBot");
    expect(appDefinitionSchema.safeParse({ ...gated, experimentalFeatureKey: "typoFeature" }).success).toBe(false);
    const notebook = getConnectableAppDefinition("paperclip-notebook")!;
    expect(notebook.experimentalFeatureKey).toBe("enablePaperclipNotebook");
    expect(isConnectorFeatureEnabled(notebook, {})).toBe(false);
    expect(isConnectorFeatureEnabled(notebook, { enablePaperclipNotebook: true })).toBe(true);
  });

  it("gates only the built-in Google Workspace connector, default off, while verification is pending", () => {
    const workspace = getConnectableAppDefinition("google-workspace")!;
    expect(workspace.experimentalFeatureKey).toBe("enableGoogleWorkspaceConnector");
    expect(isConnectorFeatureEnabled(workspace, instanceExperimentalSettingsSchema.parse({}))).toBe(false);
    expect(isConnectorFeatureEnabled(workspace, { enableGoogleWorkspaceConnector: true })).toBe(true);
    // Saved per-service Google connections keep working; only the unified entry is gated.
    for (const slug of ["gmail", "google-drive", "google-calendar", "google-docs", "google-sheets"]) {
      expect(getConnectableAppDefinition(slug)?.experimentalFeatureKey).toBeUndefined();
    }
  });

  it("keeps Dreamdata ungated and always enabled", () => {
    const dreamdata = getConnectableAppDefinition("dreamdata")!;
    expect(dreamdata.experimentalFeatureKey).toBeUndefined();
    expect(isConnectorFeatureEnabled(dreamdata, instanceExperimentalSettingsSchema.parse({}))).toBe(true);
    expect(isConnectorFeatureEnabled(dreamdata, {})).toBe(true);
  });

  it("centralizes chat provider experimental gating so Microsoft Teams Bot never piggybacks on enableChatConnectors", () => {
    for (const empty of [null, undefined, ""]) {
      expect(chatProviderExperimentalFeatureKey(empty)).toBe("enableChatConnectors");
      expect(isChatProviderEnabled(empty, {})).toBe(false);
      expect(isChatProviderEnabled(empty, { enableChatConnectors: false, enableMicrosoftTeamsBot: true })).toBe(false);
      expect(isChatProviderEnabled(empty, { enableChatConnectors: true })).toBe(true);
    }
    for (const graduated of ["agentmail", "github", "github-code-review-bot", "speko"]) {
      expect(chatProviderExperimentalFeatureKey(graduated)).toBeNull();
      expect(isChatProviderEnabled(graduated, {})).toBe(true);
    }
    for (const teams of ["microsoft-teams", "microsoft-teams-bot"]) {
      expect(chatProviderExperimentalFeatureKey(teams)).toBe("enableMicrosoftTeamsBot");
      expect(isChatProviderEnabled(teams, { enableChatConnectors: true, enableMicrosoftTeamsBot: false })).toBe(false);
      expect(isChatProviderEnabled(teams, { enableChatConnectors: false, enableMicrosoftTeamsBot: true })).toBe(true);
    }
    expect(chatProviderExperimentalFeatureKey("telegram")).toBe("enableTelegramBot");
    expect(isChatProviderEnabled("telegram", { enableChatConnectors: false, enableTelegramBot: false })).toBe(false);
    expect(isChatProviderEnabled("telegram", { enableChatConnectors: true, enableTelegramBot: false })).toBe(false);
    expect(isChatProviderEnabled("telegram", { enableChatConnectors: false, enableTelegramBot: true })).toBe(true);
    expect(isChatProviderEnabled("telegram", { enableChatConnectors: true })).toBe(true);
    expect(isChatProviderEnabled("telegram", {})).toBe(false);
    for (const chat of ["slack", "slackbot", "discord", "imessage-photon"]) {
      expect(chatProviderExperimentalFeatureKey(chat)).toBe("enableChatConnectors");
      expect(isChatProviderEnabled(chat, { enableChatConnectors: false, enableMicrosoftTeamsBot: true, enableTelegramBot: true })).toBe(false);
      expect(isChatProviderEnabled(chat, { enableChatConnectors: true, enableMicrosoftTeamsBot: false, enableTelegramBot: false })).toBe(true);
    }
  });
});

describe("Slack tool connection guidance", () => {
  // BUG-06: Slack's MCP server has no dynamic client registration, so this method needs a
  // customer-created Slack app. Its guidance must say so and link to Slack's app settings.
  it("describes the customer-created Slack app honestly and links to Slack app settings", () => {
    const method = getConnectableAppDefinition("slack")!.methods.find((candidate) => candidate.key === "mcp-oauth")!;
    expect(method.whenToUse).not.toMatch(/quickest/i);
    expect(method.consoleLinks?.register).toBe("https://api.slack.com/apps");
  });
});

describe("native connectors that need a customer-created OAuth app", () => {
  it("flags customer-OAuth-only connectors while respecting preferNativeSetup and deployment overrides", () => {
    const slack = getConnectableAppDefinition("slack")!;
    const slackbot = getConnectableAppDefinition("slackbot")!;
    expect(slack.preferNativeSetup).toBe(true);
    expect(nativeConnectorRequiresCustomerOAuthApp(slack, {})).toBe(true);
    expect(nativeConnectorRequiresCustomerOAuthApp(slack, { enableChatConnectors: true })).toBe(true);
    expect(nativeConnectorYieldsToAggregators(slack, {})).toBe(false);
    expect(nativeConnectorYieldsToAggregators(slack, { enableChatConnectors: true })).toBe(false);
    // Deployment configuration can override preferNativeSetup without a Core code change.
    expect(nativeConnectorYieldsToAggregators(slack, {}, { overrides: { slack: "yield" } })).toBe(true);
    expect(nativeConnectorRequiresCustomerOAuthApp(slackbot, {})).toBe(false);
    expect(nativeConnectorRequiresCustomerOAuthApp(slackbot, { enableChatConnectors: true })).toBe(false);
    expect(nativeConnectorYieldsToAggregators(slackbot, {})).toBe(false);
    expect(nativeConnectorYieldsToAggregators(slackbot, { enableChatConnectors: true })).toBe(false);
    expect(nativeConnectorYieldsToAggregators(slackbot, {}, { overrides: { slackbot: "yield" } })).toBe(false);
    const customOAuthOnly = { ...slack, slug: "custom-oauth-only", preferNativeSetup: undefined };
    expect(nativeConnectorYieldsToAggregators(customOAuthOnly, {})).toBe(true);
    expect(nativeConnectorYieldsToAggregators(customOAuthOnly, {}, { overrides: { "custom-oauth-only": "native" } })).toBe(false);
    const githubBot = getConnectableAppDefinition("github-code-review-bot")!;
    expect(nativeConnectorRequiresCustomerOAuthApp(githubBot, {})).toBe(false);
    const teamsBot = getConnectableAppDefinition("microsoft-teams-bot")!;
    expect(teamsBot.experimentalFeatureKey).toBe("enableMicrosoftTeamsBot");
    expect(isConnectorFeatureEnabled(teamsBot, { enableChatConnectors: true })).toBe(false);
    expect(isConnectorFeatureEnabled(teamsBot, { enableChatConnectors: false, enableMicrosoftTeamsBot: true })).toBe(true);
    expect(nativeConnectorRequiresCustomerOAuthApp(teamsBot, { enableChatConnectors: true })).toBe(false);
    expect(nativeConnectorRequiresCustomerOAuthApp(teamsBot, { enableMicrosoftTeamsBot: true })).toBe(false);
    expect(nativeConnectorYieldsToAggregators(teamsBot, { enableChatConnectors: true })).toBe(false);
    expect(nativeConnectorYieldsToAggregators(teamsBot, { enableMicrosoftTeamsBot: true })).toBe(false);
  });

  it("does not flag connectors with a managed, dynamic-registration, or credential path", () => {
    // Asana declares a Paperclip Cloud managed method, so it is never flagged,
    // even while that method's broker profile is unavailable.
    const asana = getConnectableAppDefinition("asana")!;
    expect(nativeConnectorRequiresCustomerOAuthApp(asana, {})).toBe(false);
    expect(nativeConnectorRequiresCustomerOAuthApp({ ...asana, ownershipAvailability: {
      platform_shared: true, platform_provisioned: false, customer: true, dcr: true,
    } }, {})).toBe(false);
    for (const slug of ["notion", "linear", "github"]) {
      expect(nativeConnectorRequiresCustomerOAuthApp(getConnectableAppDefinition(slug)!, {}), slug).toBe(false);
    }
    expect(nativeConnectorRequiresCustomerOAuthApp(null, {})).toBe(false);
  });
});
