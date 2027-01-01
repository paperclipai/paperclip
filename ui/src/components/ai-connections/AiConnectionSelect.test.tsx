// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AiConnectionSelect } from "./AiConnectionSelect";
import { replayLeaks } from "@/lib/analytics/replay-recording.test-utils";
import type { ComponentProps } from "react";

const appLogoMock = vi.fn((_props: Record<string, unknown>) => null);
vi.mock("@/pages/apps/AppLogo", () => ({ AppLogo: (props: Record<string, unknown>) => appLogoMock(props) }));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => { flushSync(() => root.unmount()); container.remove(); });

async function openConnections(props: Partial<ComponentProps<typeof AiConnectionSelect>> = {}) {
  flushSync(() => root.render(<AiConnectionSelect requirement={{ companyId: "company", provider: "openrouter" }}
    connections={[]} currentUserId="user" agentId="agent" agentName="Nova" adapterType="opencode_local"
    onChange={vi.fn()} onConnect={vi.fn()} {...props} />));
  const trigger = container.querySelector<HTMLElement>('[role="combobox"][aria-label="Connection"]')!;
  flushSync(() => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  await new Promise(resolve => setTimeout(resolve, 0));
  flushSync(() => {});
  return [...document.querySelectorAll<HTMLElement>('[role="option"]')];
}

it("filters OpenRouter accounts against the chosen OpenCode model", async () => {
  const options = await openConnections({ model: "zai/glm-5", connections: [{
    id: "router", grantId: "grant", companyId: "company", provider: "openrouter", method: "api_key",
    name: "Router account", ownership: "shared", status: "connected",
  }] });
  expect(options.some(option => option.textContent?.includes("Router account"))).toBe(false);
  expect(options.some(option => option.textContent?.includes("Responsible user"))).toBe(false);
});

it("disables the old subscription after switching harnesses", async () => {
  const props = {
    requirement: { companyId: "company", provider: "anthropic" as const },
    connections: [{ id: "claude", grantId: "grant", companyId: "company", provider: "anthropic" as const,
      method: "subscription" as const, name: "Claude subscription", ownership: "shared" as const, status: "connected" as const }],
    value: { mode: "shared" as const, provider: "anthropic" as const, method: "subscription" as const, connectionId: "claude", grantId: "grant" },
    currentUserId: "user", agentId: "agent", agentName: "Nova", onChange: vi.fn(), onConnect: vi.fn(),
  };
  flushSync(() => root.render(<AiConnectionSelect {...props} adapterType="claude_local" />));
  const options = await openConnections({ ...props, adapterType: "opencode_local" });
  const oldAccount = options.find(option => option.textContent?.includes("Claude subscription"));
  expect(oldAccount?.getAttribute("aria-disabled")).toBe("true");
  expect(oldAccount?.textContent).toContain("Incompatible with this harness and model");
  flushSync(() => oldAccount!.click());
  expect(props.onChange).not.toHaveBeenCalled();
});

it.each(["anthropic", "openai", "google", "openrouter"] as const)("offers %s API accounts for Pi before a model is chosen", async provider => {
  const options = await openConnections({ adapterType: "pi_local", connections: [{
    id: "key", grantId: "grant", companyId: "company", provider, method: "api_key",
    name: "Supported API account", ownership: "shared", status: "connected",
  }] });
  expect(options.some(option => option.textContent?.includes("Supported API account"))).toBe(true);
});

it.each(["anthropic", "openai", "google", "xai", "openrouter"] as const)("offers %s API accounts for OpenCode before a model is chosen", async provider => {
  const options = await openConnections({ adapterType: "opencode_local", connections: [{
    id: "key", grantId: "grant", companyId: "company", provider, method: "api_key",
    name: "Supported OpenCode API account", ownership: "shared", status: "connected",
  }] });
  expect(options.some(option => option.textContent?.includes("Supported OpenCode API account"))).toBe(true);
});

it("offers Antigravity API keys for Google OpenCode models and rejects Antigravity subscriptions", async () => {
  const connections = [
    { id: "google-key", grantId: "grant-key", companyId: "company", provider: "google" as const, method: "api_key" as const,
      name: "Antigravity API key", ownership: "shared" as const, status: "connected" as const },
    { id: "google-sub", grantId: "grant-sub", companyId: "company", provider: "google" as const, method: "subscription" as const,
      name: "Antigravity OAuth", ownership: "shared" as const, status: "connected" as const },
  ];
  const googleOptions = await openConnections({ adapterType: "opencode_local", model: "google/gemini-2.5-flash", connections });
  expect(googleOptions.some(option => option.textContent?.includes("Antigravity API key"))).toBe(true);
  expect(googleOptions.some(option => option.textContent?.includes("Antigravity OAuth"))).toBe(false);

  const openaiOptions = await openConnections({ adapterType: "opencode_local", model: "openai/gpt-5", connections });
  expect(openaiOptions.some(option => option.textContent?.includes("Antigravity API key"))).toBe(false);
});

it("uses the actual default account's sign-in method for harness compatibility", async () => {
  const options = await openConnections({ adapterType: "gemini_local", requirement: { companyId: "company", provider: "google" }, connections: [{
    id: "google", grantId: "grant", companyId: "company", provider: "google", method: "subscription",
    name: "Antigravity subscription", ownership: "personal", ownerUserId: "user", isDefault: true, status: "connected",
  }] });
  expect(options.some(option => option.textContent?.includes("Responsible user"))).toBe(false);
});

it("puts the connect action beside the missing-default message", () => {
  const connect = vi.fn();
  flushSync(() => root.render(<AiConnectionSelect requirement={{ companyId: "company", provider: "anthropic" }}
    connections={[]} currentUserId="user" agentId="agent" agentName="Nova" adapterType="claude_local"
    value={{ provider: "anthropic", method: "subscription", mode: "responsible_user" }} onChange={vi.fn()} onConnect={connect} />));
  const alert = container.querySelector('[role="alert"]')!;
  const button = alert.querySelector<HTMLButtonElement>("button");
  expect(button?.textContent).toBe("Connect an account");
  flushSync(() => button!.click());
  expect(connect).toHaveBeenCalledOnce();
});

it("masks the selected connection in the trigger and the account labels in the open list", async () => {
  const connections = [
    { id: "selected", grantId: "selected-grant", companyId: "company", provider: "anthropic" as const, method: "api_key" as const,
      name: "Claude key", accountLabel: "wren.halloway@example.test", ownership: "shared" as const, status: "connected" as const },
    { id: "other", grantId: "other-grant", companyId: "company", provider: "anthropic" as const, method: "api_key" as const,
      name: "Claude backup", accountLabel: "ivo.castellan@example.test", ownership: "shared" as const, status: "connected" as const },
  ];
  flushSync(() => root.render(<AiConnectionSelect requirement={{ companyId: "company", provider: "anthropic" }}
    connections={connections} currentUserId="user" agentId="agent" agentName="Nova" adapterType="claude_local"
    value={{ provider: "anthropic", method: "api_key", mode: "shared", connectionId: "selected", grantId: "selected-grant" }}
    onChange={vi.fn()} onConnect={vi.fn()} />));
  const trigger = container.querySelector<HTMLElement>('[role="combobox"][aria-label="Connection"]')!;
  expect(replayLeaks("wren.halloway@example.test", trigger)).toEqual({ rendered: true, recorded: false });
  flushSync(() => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  await new Promise(resolve => setTimeout(resolve, 0));
  flushSync(() => {});
  expect(document.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);
  expect(replayLeaks("ivo.castellan@example.test", document.body)).toEqual({ rendered: true, recorded: false });
  expect(replayLeaks("wren.halloway@example.test", document.body)).toEqual({ rendered: true, recorded: false });
  expect(replayLeaks("Connect an account", document.body)).toEqual({ rendered: true, recorded: false });
});

it("passes plugin provider logoUrl and darkLogoUrl to AppLogo for plugin-backed connections", async () => {
  appLogoMock.mockClear();
  const pluginKey = "fixture.managed-ai";
  const connections = [{
    id: "plugin-conn",
    grantId: "plugin-grant",
    companyId: "company",
    provider: "openai" as const,
    method: "api_key" as const,
    name: "Company Managed AI",
    ownership: "shared" as const,
    status: "connected" as const,
    routing: {
      kind: "plugin" as const,
      pluginKey,
      protocol: "chat" as const,
      auth: "bearer" as const,
      harnesses: ["opencode_local" as const],
      models: [{ id: "default", label: "Default" }],
    },
  }];
  const pluginProviders = [{
    pluginKey,
    slug: "ai-provider-fixture",
    name: "Managed AI",
    description: "Managed AI models",
    protocol: "chat" as const,
    logoUrl: "/brands/apps/paperclip.svg",
    darkLogoUrl: "/brands/apps/paperclip-dark.svg",
    harnesses: ["opencode_local" as const],
    available: true,
    models: [{ id: "default", label: "Default" }],
  }];
  await openConnections({
    adapterType: "opencode_local",
    connections,
    pluginProviders,
    value: {
      provider: "openai",
      method: "api_key",
      mode: "shared",
      connectionId: "plugin-conn",
      grantId: "plugin-grant",
    },
  });
  expect(appLogoMock).toHaveBeenCalledWith(expect.objectContaining({
    name: "Managed AI",
    logoUrl: "/brands/apps/paperclip.svg",
    darkLogoUrl: "/brands/apps/paperclip-dark.svg",
  }));
});

it("hides managed-harness connections with hideFromPlugins from manual connection selection", async () => {
  const pluginKey = "fixture.hidden-managed-ai";
  const connections = [{
    id: "hidden-plugin-conn",
    grantId: "hidden-plugin-grant",
    companyId: "company",
    provider: "openai" as const,
    method: "api_key" as const,
    name: "Managed AI",
    ownership: "shared" as const,
    status: "connected" as const,
    routing: {
      kind: "plugin" as const,
      pluginKey,
      protocol: "chat" as const,
      auth: "bearer" as const,
      harnesses: ["opencode_local" as const],
      models: [{ id: "default", label: "Default" }],
    },
  }];
  const pluginProviders = [{
    pluginKey,
    slug: "ai-provider-hidden",
    name: "Managed AI",
    description: "Managed AI models",
    protocol: "chat" as const,
    harnesses: ["opencode_local" as const],
    managedHarness: {
      baseHarness: "opencode_local" as const,
      label: "Managed AI",
      hideFromPlugins: true,
      hideModelSelector: true,
      autoEnable: true,
    },
    available: true,
    models: [{ id: "default", label: "Default" }],
  }];
  const options = await openConnections({
    adapterType: "opencode_local",
    connections,
    pluginProviders,
  });
  expect(options.some((option) => option.textContent?.includes("Managed AI"))).toBe(false);
});

it.each([true, false])("applies You.com availability to saved and default accounts (available=%s)", async allowYouCom => {
  const options = await openConnections({
    adapterType: "codex_local", allowYouCom, requirement: { companyId: "company", provider: "openai" },
    connections: [{
      id: "you", grantId: "grant", companyId: "company", provider: "openai", method: "api_key",
      routing: { kind: "youcom-inference", protocol: "chat", auth: "bearer", models: [] },
      name: "Inference account", ownership: "personal", ownerUserId: "user", isDefault: true, status: "connected",
    }],
  });
  expect(options.some(option => option.textContent?.includes("Inference account"))).toBe(allowYouCom);
  expect(options.some(option => option.textContent?.includes("Responsible user"))).toBe(allowYouCom);
});

it("warns when pinning an agent to a restricted-audience shared connection or personal connection", () => {
  const restrictedShared = {
    id: "shared-1",
    grantId: "grant-1",
    companyId: "company",
    provider: "anthropic" as const,
    method: "subscription" as const,
    name: "Devin Claude",
    ownership: "shared" as const,
    status: "connected" as const,
    restrictedAudience: { userCount: 1, teamCount: 0 },
  };
  flushSync(() => root.render(
    <AiConnectionSelect
      requirement={{ companyId: "company", provider: "anthropic" }}
      connections={[restrictedShared]}
      currentUserId="user"
      agentId="agent"
      agentName="Bug Bot"
      adapterType="claude_local"
      value={{ provider: "anthropic", method: "subscription", mode: "shared", connectionId: "shared-1", grantId: "grant-1" }}
      onChange={vi.fn()}
      onConnect={vi.fn()}
    />,
  ));
  const warning = container.querySelector('[data-testid="ai-connection-restricted-audience-warning"]');
  expect(warning?.textContent).toContain("Only 1 person can use this connection");
  expect(warning?.textContent).toContain("Responsible user’s default");

  // Unrestricted shared connection shows no warning.
  flushSync(() => root.render(
    <AiConnectionSelect
      requirement={{ companyId: "company", provider: "anthropic" }}
      connections={[{ ...restrictedShared, restrictedAudience: undefined }]}
      currentUserId="user"
      agentId="agent"
      agentName="Bug Bot"
      adapterType="claude_local"
      value={{ provider: "anthropic", method: "subscription", mode: "shared", connectionId: "shared-1", grantId: "grant-1" }}
      onChange={vi.fn()}
      onConnect={vi.fn()}
    />,
  ));
  expect(container.querySelector('[data-testid="ai-connection-restricted-audience-warning"]')).toBeNull();
});
