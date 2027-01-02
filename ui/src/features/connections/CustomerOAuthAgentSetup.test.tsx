// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { getConnectableAppDefinition } from "@paperclipai/shared";
import {
  CustomerOAuthAgentSetup,
  buildCustomerOAuthAgentSetupPrompt,
} from "./CustomerOAuthAgentSetup";

const host = document.createElement("div");
let root: ReturnType<typeof createRoot> | null = null;

afterEach(() => {
  if (root) {
    flushSync(() => root!.unmount());
    root = null;
  }
  host.remove();
});

function withQueryClient(node: ReactNode, client = new QueryClient()) {
  return <QueryClientProvider client={client}>{node}</QueryClientProvider>;
}

function renderSetup(props: Partial<React.ComponentProps<typeof CustomerOAuthAgentSetup>> = {}) {
  const entry = getConnectableAppDefinition("x")!;
  const method = entry.methods.find((candidate) => candidate.key === "customer-write-oauth")!;
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => {
    root!.render(
      withQueryClient(
        <CustomerOAuthAgentSetup
          entry={entry}
          method={method}
          callbackUrl="https://paperclip.example.com/api/tools/oauth/callback"
          manualFields={<div data-testid="manual-oauth-fields">Manual OAuth Form</div>}
          {...props}
        />,
      ),
    );
  });
}

describe("buildCustomerOAuthAgentSetupPrompt", () => {
  it("builds a metadata-driven setup prompt for X customer OAuth methods", () => {
    const entry = getConnectableAppDefinition("x")!;
    const writeMethod = entry.methods.find((candidate) => candidate.key === "customer-write-oauth")!;
    const readMethod = entry.methods.find((candidate) => candidate.key === "customer-read-oauth")!;

    const writePrompt = buildCustomerOAuthAgentSetupPrompt({
      entry,
      method: writeMethod,
      callbackUrl: "https://paperclip.example.com/api/tools/oauth/callback",
    });
    expect(writePrompt).toContain("Set up an OAuth 2.0 app so my Paperclip server can connect to X");
    expect(writePrompt).toContain("https://paperclip.example.com/api/tools/oauth/callback");
    expect(writePrompt).toContain("https://console.x.com");
    expect(writePrompt).toContain("https://docs.x.com/tools/mcp");
    expect(writePrompt).toContain("- tweet.write");
    expect(writePrompt).toContain("- offline.access");
    expect(writePrompt).not.toContain("- dm.read");
    expect(writePrompt).toContain("CAPTCHA");
    expect(writePrompt).toContain("Never print, echo, log, save to disk, or screenshot any secret values");
    expect(writePrompt).toContain("never log, save to disk, or screenshot the Client secret");

    const readPrompt = buildCustomerOAuthAgentSetupPrompt({
      entry,
      method: readMethod,
      callbackUrl: "https://paperclip.example.com/api/tools/oauth/callback",
    });
    expect(readPrompt).toContain("- tweet.read");
    expect(readPrompt).not.toContain("- tweet.write");
  });

  it("embeds live progress and direct oauth-client delivery instructions when handoff is present", () => {
    const entry = getConnectableAppDefinition("x")!;
    const method = entry.methods.find((candidate) => candidate.key === "customer-write-oauth")!;
    const prompt = buildCustomerOAuthAgentSetupPrompt({
      entry,
      method,
      callbackUrl: "https://paperclip.example.com/api/tools/oauth/callback",
      handoff: {
        progress: {
          id: "prog-x-1",
          companyId: "co-1",
          purpose: "oauth_connection",
          subjectId: "x",
          status: "waiting",
          items: [],
          summary: null,
          hasOAuthClient: false,
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2099-01-01T00:00:00.000Z",
          updatedAt: "2099-01-01T00:00:00.000Z",
        },
        token: "tok-x-secret",
        urls: {
          checklist: "https://paperclip.example.com/api/agent-setup-progress/prog-x-1/checklist",
          item: "https://paperclip.example.com/api/agent-setup-progress/prog-x-1/items/{key}",
          finish: "https://paperclip.example.com/api/agent-setup-progress/prog-x-1/finish",
          oauthClient: "https://paperclip.example.com/api/agent-setup-progress/prog-x-1/oauth-client",
        },
      },
    });
    expect(prompt).toContain("https://paperclip.example.com/api/agent-setup-progress/prog-x-1/oauth-client");
    expect(prompt).toContain("Authorization: Bearer tok-x-secret");
    expect(prompt).toContain("send-credentials");
  });
});

describe("CustomerOAuthAgentSetup", () => {
  it("leads with the agent setup prompt and tucks manual OAuth fields under Advanced", () => {
    renderSetup();
    expect(host.querySelector('[data-testid="customer-oauth-agent-setup"]')).not.toBeNull();
    expect(host.textContent).toContain("Set it up with your agent");
    expect(host.querySelector('[data-testid="manual-oauth-fields"]')).toBeNull();

    const advancedBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Advanced"),
    );
    expect(advancedBtn).toBeDefined();
    flushSync(() => advancedBtn!.click());
    expect(host.querySelector('[data-testid="manual-oauth-fields"]')).not.toBeNull();
  });

  it("opens Advanced automatically when an error or saved credentials are present", () => {
    renderSetup({ error: "Invalid OAuth client" });
    expect(host.querySelector('[data-testid="manual-oauth-fields"]')).not.toBeNull();
  });

  it("creates an oauth_connection progress handoff and auto-fills credentials delivered by the agent", async () => {
    const onAgentOAuthClientReceived = vi.fn();
    const create = vi.fn().mockResolvedValue({
      progress: {
        id: "prog-x-live",
        companyId: "co-1",
        purpose: "oauth_connection" as const,
        subjectId: "x",
        status: "in_progress" as const,
        items: [],
        summary: null,
        hasOAuthClient: true,
        expiresAt: "2099-01-01T00:00:00.000Z",
        createdAt: "2099-01-01T00:00:00.000Z",
        updatedAt: "2099-01-01T00:00:01.000Z",
      },
      token: "tok-live",
      urls: {
        checklist: "https://paperclip.example.com/api/agent-setup-progress/prog-x-live/checklist",
        item: "https://paperclip.example.com/api/agent-setup-progress/prog-x-live/items/{key}",
        finish: "https://paperclip.example.com/api/agent-setup-progress/prog-x-live/finish",
        oauthClient: "https://paperclip.example.com/api/agent-setup-progress/prog-x-live/oauth-client",
      },
    });
    const get = vi.fn().mockResolvedValue({
      id: "prog-x-live",
      companyId: "co-1",
      purpose: "oauth_connection" as const,
      subjectId: "x",
      status: "done" as const,
      items: [],
      summary: "Configured X OAuth client.",
      hasOAuthClient: true,
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: "2099-01-01T00:00:00.000Z",
      updatedAt: "2099-01-01T00:00:01.000Z",
    });
    const getOAuthClient = vi.fn().mockResolvedValue({
      clientId: "x-agent-client-id",
      clientSecret: "x-agent-client-secret",
    });

    await act(async () => {
      renderSetup({
        companyId: "co-1",
        progressAccountId: "user-1",
        progressClient: { create, get, getOAuthClient },
        onAgentOAuthClientReceived,
      });
    });

    expect(create).toHaveBeenCalledWith("co-1", {
      purpose: "oauth_connection",
      subjectId: "x",
    });
    await vi.waitFor(() => {
      expect(getOAuthClient).toHaveBeenCalledWith("prog-x-live");
      expect(onAgentOAuthClientReceived).toHaveBeenCalledWith({
        clientId: "x-agent-client-id",
        clientSecret: "x-agent-client-secret",
      });
    });
    expect(host.querySelector('[data-testid="agent-oauth-client-ready"]')?.textContent).toContain(
      "Your agent configured the X OAuth client",
    );
  });

  it("reloads and re-delivers credentials when switching between X access methods", async () => {
    const entry = getConnectableAppDefinition("x")!;
    const writeMethod = entry.methods.find((candidate) => candidate.key === "customer-write-oauth")!;
    const readMethod = entry.methods.find((candidate) => candidate.key === "customer-read-oauth")!;
    const onAgentOAuthClientReceived = vi.fn();
    const progress = {
      id: "prog-x-switch",
      companyId: "co-1",
      purpose: "oauth_connection" as const,
      subjectId: "x",
      status: "done" as const,
      items: [],
      summary: "Configured X OAuth client.",
      hasOAuthClient: true,
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: "2099-01-01T00:00:00.000Z",
      updatedAt: "2099-01-01T00:00:01.000Z",
    };
    const progressClient = {
      create: vi.fn().mockResolvedValue({
        progress,
        token: "tok-switch",
        urls: {
          checklist: "https://paperclip.example.com/api/agent-setup-progress/prog-x-switch/checklist",
          item: "https://paperclip.example.com/api/agent-setup-progress/prog-x-switch/items/{key}",
          finish: "https://paperclip.example.com/api/agent-setup-progress/prog-x-switch/finish",
          oauthClient: "https://paperclip.example.com/api/agent-setup-progress/prog-x-switch/oauth-client",
        },
      }),
      get: vi.fn().mockResolvedValue(progress),
      getOAuthClient: vi.fn().mockResolvedValue({
        clientId: "x-switch-client-id",
        clientSecret: "x-switch-client-secret",
      }),
    };
    const queryClient = new QueryClient();
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        withQueryClient(
          <CustomerOAuthAgentSetup
            entry={entry}
            method={writeMethod}
            callbackUrl="https://paperclip.example.com/api/tools/oauth/callback"
            companyId="co-1"
            progressAccountId="user-switch"
            progressClient={progressClient}
            onAgentOAuthClientReceived={onAgentOAuthClientReceived}
            manualFields={<div data-testid="manual-oauth-fields">Manual OAuth Form</div>}
          />,
          queryClient,
        ),
      );
    });

    await vi.waitFor(() => {
      expect(onAgentOAuthClientReceived).toHaveBeenCalledTimes(1);
    });

    // Switching from Read & post to Read only keeps the component mounted;
    // it must reload and re-deliver credentials for the newly selected method.
    await act(async () => {
      root!.render(
        withQueryClient(
          <CustomerOAuthAgentSetup
            entry={entry}
            method={readMethod}
            callbackUrl="https://paperclip.example.com/api/tools/oauth/callback"
            companyId="co-1"
            progressAccountId="user-switch"
            progressClient={progressClient}
            onAgentOAuthClientReceived={onAgentOAuthClientReceived}
            manualFields={<div data-testid="manual-oauth-fields">Manual OAuth Form</div>}
          />,
          queryClient,
        ),
      );
    });

    await vi.waitFor(() => {
      expect(onAgentOAuthClientReceived).toHaveBeenCalledTimes(2);
    });
    expect(onAgentOAuthClientReceived).toHaveBeenLastCalledWith({
      clientId: "x-switch-client-id",
      clientSecret: "x-switch-client-secret",
    });
  });
});
