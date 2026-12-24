// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { genericConnectGuidance, newCustomHeaderRow } from "@/pages/apps/generic-mcp-connect";
import { GenericMcpConnectStep } from "./GenericMcpConnectStep";
import { isBlockedFromReplay } from "@/lib/analytics/replay-recording.test-utils";

vi.mock("@/api/tools", () => ({ toolsApi: {} }));
vi.mock("@/pages/apps/AppLogo", () => ({ AppLogo: () => null }));

describe("Machine sign-in in the custom server step", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function render(machineSignIn: { companyId: string; onConnected: () => void } | null) {
    await act(async () => {
      root.render(
        <GenericMcpConnectStep
          link="https://mcp.example/mcp" name="" needsKey={false} keyValue="" onKeyChange={() => undefined}
          authMode="auto" onAuthModeChange={() => undefined} headers={[newCustomHeaderRow()]} onHeadersChange={() => undefined}
          oauthClientId="" onOAuthClientIdChange={() => undefined} oauthClientSecret="" onOAuthClientSecretChange={() => undefined}
          advancedOpen onAdvancedOpenChange={() => undefined} guidance={null} submitting={false}
          onBack={() => undefined} onConnect={() => undefined} machineSignIn={machineSignIn}
          defaults={<p data-testid="access-defaults">Connects for every agent. Change</p>}
        />,
      );
    });
  }
  const buttons = () => [...container.querySelectorAll("button")].map((button) => button.textContent ?? "");

  it("is offered for organization connections and replaces Check link with its own setup", async () => {
    await render({ companyId: "company-1", onConnected: () => undefined });
    const option = [...container.querySelectorAll('[role="radio"]')].find((item) => item.textContent?.includes("Machine sign-in"));
    expect(option).toBeDefined();
    expect(buttons()).toContain("Check link");
    await act(async () => { (option as HTMLElement).click(); });
    expect(container.querySelector('[data-testid="machine-sign-in-setup"]')).not.toBeNull();
    expect(buttons()).not.toContain("Check link");
    expect(buttons()).toContain("Create key");
    // Who gets access stays visible and changeable while machine setup is open.
    expect(container.querySelector('[data-testid="access-defaults"]')).not.toBeNull();
  });

  it("keeps machine sign-in open when arrow keys move its own method choice", async () => {
    await render({ companyId: "company-1", onConnected: () => undefined });
    const option = [...container.querySelectorAll('[role="radio"]')].find((item) => item.textContent?.includes("Machine sign-in"));
    await act(async () => { (option as HTMLElement).click(); });
    const inner = [...container.querySelectorAll('[role="radio"]')].find((item) => item.textContent === "Paperclip key (recommended)") as HTMLElement;
    await act(async () => { inner.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    expect(container.querySelector('[data-testid="machine-sign-in-setup"]')).not.toBeNull();
    const secret = [...container.querySelectorAll('[role="radio"]')].find((item) => item.textContent === "Client secret");
    expect(secret?.getAttribute("aria-checked")).toBe("true");
  });

  it("is not offered for personal connections", async () => {
    await render(null);
    expect(container.textContent).not.toContain("Machine sign-in");
  });
});

describe("Browser sign-in callback URL and client fields in the custom server step", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("opens the callback URL and client fields when automatic sign-in registration fails", async () => {
    const callbackUrl = "https://paperclip.example.test/api/tools/oauth/callback";
    const guidance = genericConnectGuidance(
      "oauth_dynamic_client_registration_failed",
      "The authorization server rejected Paperclip's callback URL.",
      { providerError: "invalid_redirect_uri", upstreamStatus: 400 },
    );
    await act(async () => {
      root.render(
        <GenericMcpConnectStep
          link="https://mcp.example/mcp" name="" needsKey={false} keyValue="" onKeyChange={() => undefined}
          authMode="oauth" onAuthModeChange={() => undefined} headers={[newCustomHeaderRow()]} onHeadersChange={() => undefined}
          oauthClientId="" onOAuthClientIdChange={() => undefined} oauthClientSecret="" onOAuthClientSecretChange={() => undefined}
          callbackUrl={callbackUrl}
          advancedOpen onAdvancedOpenChange={() => undefined} guidance={guidance} submitting={false}
          onBack={() => undefined} onConnect={() => undefined} machineSignIn={null}
        />,
      );
    });
    expect(container.textContent).toContain("Paperclip callback URL");
    expect(container.textContent).toContain(callbackUrl);
    expect(container.querySelector('button[aria-label="Copy callback URL"]')).not.toBeNull();
    expect(container.querySelector("#generic-mcp-client-id")).not.toBeNull();
    expect(container.querySelector("#generic-mcp-client-secret")).not.toBeNull();
  });
});

describe("Session replay in the custom server step", () => {
  it("blocks the server link, which can carry an API key, from session replay", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <GenericMcpConnectStep
          link="https://mcp.example/mcp?api_key=mcpk_Zt4wR8pLq2" name="" needsKey={false} keyValue="" onKeyChange={() => undefined}
          authMode="auto" onAuthModeChange={() => undefined} headers={[newCustomHeaderRow()]} onHeadersChange={() => undefined}
          oauthClientId="" onOAuthClientIdChange={() => undefined} oauthClientSecret="" onOAuthClientSecretChange={() => undefined}
          advancedOpen={false} onAdvancedOpenChange={() => undefined} guidance={null} submitting={false}
          onBack={() => undefined} onConnect={() => undefined} machineSignIn={null}
        />,
      );
    });
    expect(isBlockedFromReplay("mcpk_Zt4wR8pLq2", container)).toBe(true);
    act(() => root.unmount());
    container.remove();
  });
});
