// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PLUGIN_REPLAY_GATEWAY_HOSTS_ATTRIBUTE,
  PLUGIN_REPLAY_GATEWAY_SLUGS_ATTRIBUTE,
  PLUGIN_REPLAY_WORK_CONTENT_ENABLED_ATTRIBUTE,
  PLUGIN_REPLAY_WORK_CONTENT_ENABLED_VALUE,
  REFRESH_SESSION_REPLAY_EVENT,
  classifyConnectionWithPlugin,
  notifyPluginSessionReplayRefresh,
  readPluginReplayPolicy,
  readPluginReplayPolicySnapshot,
  readPluginReplayWorkContentEnabled,
  subscribePluginReplayPolicy,
} from "./plugin-replay-bridge";
import {
  isReplayWorkContentSourceChange,
  replayWorkContentQueryKeys,
} from "./replay-work-content-keys";

describe("isReplayWorkContentSourceChange", () => {
  it("matches every connection-adding action family and company import", () => {
    for (const action of [
      "tool_connection.created",
      "tool_connection.oauth_connected",
      "tool_app.oauth_connected",
      "tool_example.installed",
      "tool_application.connected",
      "connection_installs.created",
      "ai_connection.connected",
      "chat_endpoint.created",
      "chat_github.connected",
      "email_endpoint.created",
      "company.imported",
    ]) {
      expect(isReplayWorkContentSourceChange(action)).toBe(true);
    }
  });

  it("ignores frequent non-source-changing actions and unrelated activity", () => {
    for (const action of [
      "tool_connection.health_check",
      "tool_connection.catalog_refresh",
      "tool_connection.credential_resolution",
      "tool_connection.webhook_processed",
      "ai_connection.credential_refreshed",
      "chat_endpoint.webhook_verified",
      "issue.updated",
      null,
      undefined,
      "",
    ]) {
      expect(isReplayWorkContentSourceChange(action)).toBe(false);
    }
  });

  it("builds stable query keys scoped by company", () => {
    expect(replayWorkContentQueryKeys.all).toEqual(["replay-work-content"]);
    expect(replayWorkContentQueryKeys.connections("co-1")).toEqual(["replay-work-content", "co-1", "connections"]);
    expect(replayWorkContentQueryKeys.chatEndpoints("co-1")).toEqual(["replay-work-content", "co-1", "chat-endpoints"]);
  });
});

describe("plugin-replay-bridge", () => {
  afterEach(() => {
    document.documentElement.removeAttribute(PLUGIN_REPLAY_WORK_CONTENT_ENABLED_ATTRIBUTE);
    document.documentElement.removeAttribute(PLUGIN_REPLAY_GATEWAY_SLUGS_ATTRIBUTE);
    document.documentElement.removeAttribute(PLUGIN_REPLAY_GATEWAY_HOSTS_ATTRIBUTE);
  });

  it("reads plugin work-content opt-in and gateway classification attributes from <html>", () => {
    expect(readPluginReplayWorkContentEnabled()).toBe(false);
    document.documentElement.setAttribute(
      PLUGIN_REPLAY_WORK_CONTENT_ENABLED_ATTRIBUTE,
      PLUGIN_REPLAY_WORK_CONTENT_ENABLED_VALUE,
    );
    expect(readPluginReplayWorkContentEnabled()).toBe(true);

    document.documentElement.setAttribute(PLUGIN_REPLAY_GATEWAY_SLUGS_ATTRIBUTE, "custom-router, relay-hub");
    document.documentElement.setAttribute(PLUGIN_REPLAY_GATEWAY_HOSTS_ATTRIBUTE, ".gateway.example.test");

    const policy = readPluginReplayPolicy();
    expect(
      classifyConnectionWithPlugin(
        {
          name: "Router",
          config: { sourceTemplateKey: "custom-router" },
          transportConfig: {},
        },
        policy,
      ),
    ).toBe(true);
    expect(
      classifyConnectionWithPlugin(
        {
          name: "Remote MCP",
          config: {},
          transportConfig: { url: "https://mcp.gateway.example.test/v1" },
        },
        policy,
      ),
    ).toBe(true);
    expect(
      classifyConnectionWithPlugin(
        {
          name: "Linear",
          config: { sourceTemplateKey: "linear" },
          transportConfig: { url: "https://mcp.linear.app/mcp" },
        },
        policy,
      ),
    ).toBe(false);
  });

  it("observes plugin replay attribute mutations and notifies refresh listeners safely", async () => {
    const onMutation = vi.fn();
    const unsubscribe = subscribePluginReplayPolicy(onMutation);
    try {
      expect(readPluginReplayPolicySnapshot()).toBe("||");
      document.documentElement.setAttribute(PLUGIN_REPLAY_GATEWAY_SLUGS_ATTRIBUTE, "extra-gateway");
      await Promise.resolve();
      expect(onMutation).toHaveBeenCalled();
      expect(readPluginReplayPolicySnapshot()).toBe("|extra-gateway|");
    } finally {
      unsubscribe();
    }

    const received: string[] = [];
    const listener = (event: Event) => received.push(event.type);
    window.addEventListener(REFRESH_SESSION_REPLAY_EVENT, listener);
    try {
      notifyPluginSessionReplayRefresh();
      expect(received).toEqual([REFRESH_SESSION_REPLAY_EVENT]);
    } finally {
      window.removeEventListener(REFRESH_SESSION_REPLAY_EVENT, listener);
    }
  });
});
