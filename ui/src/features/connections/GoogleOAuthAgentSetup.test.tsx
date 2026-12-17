// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import {
  GOOGLE_WORKSPACE_CLOSED_BETA_ALPHA_NOTICE,
  GOOGLE_WORKSPACE_CLOSED_BETA_SLUG,
  appDefinitionForDeployment,
  getConnectableAppDefinition,
  isCloudOnlyConnectionMethod,
  isGoogleWorkspaceUnifiedSlug,
} from "@paperclipai/shared";
import {
  GoogleOAuthAgentSetup,
  buildGoogleOAuthAgentSetupPrompt,
} from "./GoogleOAuthAgentSetup";

const GOOGLE_SLUGS = [
  "gmail",
  "google-calendar",
  "google-chat",
  "google-docs",
  "google-drive",
  "google-people",
  "google-sheets",
  "google-slides",
  "google-workspace-search",
  "google-workspace",
] as const;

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

function renderSetup(props: Partial<React.ComponentProps<typeof GoogleOAuthAgentSetup>> = {}) {
  const entry = getConnectableAppDefinition("google-sheets")!;
  const method = entry.methods.find((candidate) => candidate.key === "customer-write-oauth")!;
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => {
    root!.render(
      withQueryClient(
        <GoogleOAuthAgentSetup
          entry={entry}
          method={method}
          callbackUrl="http://localhost:3101/api/tools/oauth/callback"
          manualFields={<div data-testid="manual-oauth-fields">Manual OAuth Form</div>}
          {...props}
        />,
      ),
    );
  });
}

describe("buildGoogleOAuthAgentSetupPrompt", () => {
  it("includes connector guidance, callback URL, console link, and scopes for Google Sheets", () => {
    const entry = getConnectableAppDefinition("google-sheets")!;
    const method = entry.methods.find((candidate) => candidate.key === "customer-write-oauth")!;
    const prompt = buildGoogleOAuthAgentSetupPrompt({
      entry,
      method,
      callbackUrl: "http://localhost:3101/api/tools/oauth/callback",
    });

    expect(prompt).toContain("Google Sheets (Read & edit)");
    expect(prompt).toContain("http://localhost:3101/api/tools/oauth/callback");
    expect(prompt).toContain("https://console.cloud.google.com/auth/clients");
    expect(prompt).toContain("Enable the Drive, Sheets, and Sheets MCP APIs");
    expect(prompt).toContain("https://www.googleapis.com/auth/spreadsheets");
    expect(prompt).toContain("Client ID and Client secret");
    expect(prompt).toContain("non-technical user");
    expect(prompt).toContain("Do not install `gcloud` CLI");
    expect(prompt).toContain("Always end every turn by telling me the exact one next step");
    expect(prompt).toContain("USE YOUR BROWSER");
    expect(prompt).toContain("only sign in to Google");
  });

  it("covers all self-hosted Google connectors", () => {
    for (const slug of GOOGLE_SLUGS) {
      const entry = getConnectableAppDefinition(slug);
      expect(entry, `missing definition for ${slug}`).toBeDefined();
      expect(entry!.methods.some(isCloudOnlyConnectionMethod)).toBe(true);
      const selfHosted = appDefinitionForDeployment(entry!, { cloudHosted: false });
      const customerOAuth = selfHosted.methods.find(
        (candidate) => candidate.auth === "oauth" && (candidate.ownershipModes ?? []).includes("customer"),
      );
      expect(customerOAuth, `missing customer OAuth method for ${slug}`).toBeDefined();
      const prompt = buildGoogleOAuthAgentSetupPrompt({
        entry: selfHosted,
        method: customerOAuth!,
        callbackUrl: "https://paperclip.example.com/api/tools/oauth/callback",
      });
      expect(prompt).toContain(selfHosted.name);
      expect(prompt).toContain("https://paperclip.example.com/api/tools/oauth/callback");
    }
  });
});

describe("GoogleOAuthAgentSetup", () => {
  it("shows the agent setup prompt and hides manual OAuth fields under Advanced by default", () => {
    renderSetup();

    expect(host.querySelector('[data-testid="self-hosted-google-agent-setup"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="Set it up with your agent"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="manual-oauth-fields"]')).toBeNull();

    const advancedTrigger = [...host.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Advanced",
    );
    expect(advancedTrigger).toBeDefined();
    flushSync(() => advancedTrigger!.click());

    expect(host.querySelector('[data-testid="manual-oauth-fields"]')).not.toBeNull();
  });

  it("opens Advanced automatically when credentials are already filled", () => {
    renderSetup({ hasCredentials: true });

    expect(host.querySelector('[data-testid="manual-oauth-fields"]')).not.toBeNull();
  });

  it("reopens Advanced when an error occurs after the user closes it with filled credentials", () => {
    const entry = getConnectableAppDefinition("google-sheets")!;
    const method = entry.methods.find((candidate) => candidate.key === "customer-write-oauth")!;
    document.body.append(host);
    root = createRoot(host);

    const queryClient = new QueryClient();
    const renderWith = (error: string | null) => {
      act(() => {
        root!.render(
          withQueryClient(
            <GoogleOAuthAgentSetup
              entry={entry}
              method={method}
              callbackUrl="http://localhost:3101/api/tools/oauth/callback"
              hasCredentials
              error={error}
              manualFields={<div data-testid="manual-oauth-fields">Manual OAuth Form</div>}
            />,
            queryClient,
          ),
        );
      });
    };

    renderWith(null);
    expect(host.querySelector('[data-testid="manual-oauth-fields"]')).not.toBeNull();

    const advancedTrigger = [...host.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Advanced",
    );
    expect(advancedTrigger).toBeDefined();
    flushSync(() => advancedTrigger!.click());
    expect(host.querySelector('[data-testid="manual-oauth-fields"]')).toBeNull();

    renderWith("Invalid OAuth client ID");
    expect(host.querySelector('[data-testid="manual-oauth-fields"]')).not.toBeNull();
  });

  it("renders the alpha notice and dynamically scopes the prompt to selected Google Workspace services", () => {
    const entry = getConnectableAppDefinition(GOOGLE_WORKSPACE_CLOSED_BETA_SLUG)!;
    const method = entry.methods[0]!;
    expect(isGoogleWorkspaceUnifiedSlug(entry.slug)).toBe(true);

    const prompt = buildGoogleOAuthAgentSetupPrompt({
      entry,
      method,
      callbackUrl: "https://paperclip.example.com/api/tools/oauth/callback",
      workspaceServices: { gmail: "read" },
    });
    expect(prompt).toContain("Gmail (Read only)");
    expect(prompt).toContain("Gmail API");
    expect(prompt).toContain("Gmail MCP API");
    expect(prompt).toContain("Google Developer Preview access required");
    expect(prompt).toContain("https://www.googleapis.com/auth/gmail.readonly");
    expect(prompt).toContain('Name the project, app, and OAuth client "Paperclip Beta"');
    expect(prompt).toContain("just for the Paperclip Beta and that the live version will be much easier");
    expect(prompt).not.toContain("Google Calendar API");
    expect(prompt).not.toContain("https://www.googleapis.com/auth/spreadsheets");

    document.body.append(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        withQueryClient(
          <GoogleOAuthAgentSetup
            entry={entry}
            method={method}
            callbackUrl="https://paperclip.example.com/api/tools/oauth/callback"
            alphaNotice={GOOGLE_WORKSPACE_CLOSED_BETA_ALPHA_NOTICE}
            workspaceServices={{ gmail: "read" }}
            onWorkspaceServicesChange={() => {}}
            manualFields={<div data-testid="manual-oauth-fields">Manual OAuth Form</div>}
          />,
        ),
      );
    });

    expect(host.textContent).toContain(GOOGLE_WORKSPACE_CLOSED_BETA_ALPHA_NOTICE);
    expect(host.querySelector('[data-testid="google-workspace-inline-services"]')).not.toBeNull();
  });

  it("embeds live checklist and direct OAuth client delivery instructions when a handoff is provided", () => {
    const entry = getConnectableAppDefinition(GOOGLE_WORKSPACE_CLOSED_BETA_SLUG)!;
    const method = entry.methods[0]!;
    const base = "https://paperclip.example.com/api/agent-setup-progress/prog-1";
    const prompt = buildGoogleOAuthAgentSetupPrompt({
      entry,
      method,
      callbackUrl: "https://paperclip.example.com/api/tools/oauth/callback",
      workspaceServices: { gmail: "write" },
      handoff: {
        progress: {
          id: "prog-1",
          companyId: "company-1",
          purpose: "google_oauth_connection",
          subjectId: entry.slug,
          status: "waiting",
          items: [],
          summary: null,
          hasOAuthClient: false,
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        token: "pcsp_test_token",
        urls: {
          checklist: `${base}/checklist`,
          item: `${base}/items/{key}`,
          finish: `${base}/finish`,
          oauthClient: `${base}/oauth-client`,
        },
      },
    });

    expect(prompt).toContain(`${base}/checklist`);
    expect(prompt).toContain(`${base}/oauth-client`);
    expect(prompt).toContain("Authorization: Bearer pcsp_test_token");
    expect(prompt).toContain("never put the Client secret in the finish summary");
  });

  it("loads OAuth client credentials from live progress and notifies the parent without opening Advanced", async () => {
    const entry = getConnectableAppDefinition(GOOGLE_WORKSPACE_CLOSED_BETA_SLUG)!;
    const method = entry.methods[0]!;
    const onReceived = vi.fn();
    const progress = {
      id: "prog-ready",
      companyId: "company-1",
      purpose: "google_oauth_connection" as const,
      subjectId: entry.slug,
      status: "done" as const,
      items: [{ key: "send-credentials", title: "Send OAuth client to Paperclip", status: "done" as const, detail: null }],
      summary: "Ready to sign in.",
      hasOAuthClient: true,
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const base = "https://paperclip.example.com/api/agent-setup-progress/prog-ready";
    const progressClient = {
      create: async () => ({
        progress,
        token: "pcsp_test",
        urls: { checklist: `${base}/checklist`, item: `${base}/items/{key}`, finish: `${base}/finish`, oauthClient: `${base}/oauth-client` },
      }),
      get: async () => progress,
      getOAuthClient: async () => ({ clientId: "agent-client-id", clientSecret: "agent-client-secret" }),
    };

    document.body.append(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        withQueryClient(
          <GoogleOAuthAgentSetup
            entry={entry}
            method={method}
            callbackUrl="https://paperclip.example.com/api/tools/oauth/callback"
            companyId="company-1"
            progressAccountId="test-account-ready"
            progressClient={progressClient}
            onAgentOAuthClientReceived={onReceived}
            manualFields={<div data-testid="manual-oauth-fields">Manual OAuth Form</div>}
          />,
        ),
      );
    });

    await vi.waitFor(() => {
      expect(onReceived).toHaveBeenCalledWith({
        clientId: "agent-client-id",
        clientSecret: "agent-client-secret",
      });
    });
    expect(host.querySelector('[data-testid="agent-oauth-client-ready"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="manual-oauth-fields"]')).toBeNull();
  });

  it("retries failed credential reads automatically and offers a manual Try again action", async () => {
    const entry = getConnectableAppDefinition(GOOGLE_WORKSPACE_CLOSED_BETA_SLUG)!;
    const method = entry.methods[0]!;
    const onReceived = vi.fn();
    let calls = 0;
    const progress = {
      id: "prog-retry",
      companyId: "company-1",
      purpose: "google_oauth_connection" as const,
      subjectId: entry.slug,
      status: "done" as const,
      items: [{ key: "send-credentials", title: "Send OAuth client to Paperclip", status: "done" as const, detail: null }],
      summary: "Ready to sign in.",
      hasOAuthClient: true,
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const base = "https://paperclip.example.com/api/agent-setup-progress/prog-retry";
    const progressClient = {
      create: async () => ({
        progress,
        token: "pcsp_test",
        urls: { checklist: `${base}/checklist`, item: `${base}/items/{key}`, finish: `${base}/finish`, oauthClient: `${base}/oauth-client` },
      }),
      get: async () => progress,
      getOAuthClient: async () => {
        calls += 1;
        if (calls <= 3) throw new Error("transient network error");
        return { clientId: "recovered-client-id", clientSecret: "recovered-secret" };
      },
    };

    document.body.append(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        withQueryClient(
          <GoogleOAuthAgentSetup
            entry={entry}
            method={method}
            callbackUrl="https://paperclip.example.com/api/tools/oauth/callback"
            companyId="company-1"
            progressAccountId="test-account-retry"
            progressClient={progressClient}
            onAgentOAuthClientReceived={onReceived}
            manualFields={<div data-testid="manual-oauth-fields">Manual OAuth Form</div>}
          />,
        ),
      );
    });

    await vi.waitFor(() => {
      const retryButton = [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Try again");
      expect(retryButton).toBeDefined();
    }, { timeout: 3000 });
    expect(calls).toBe(3);

    const retryButton = [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Try again")!;
    act(() => { retryButton.click(); });

    await vi.waitFor(() => {
      expect(onReceived).toHaveBeenCalledWith({
        clientId: "recovered-client-id",
        clientSecret: "recovered-secret",
      });
    });
    expect(host.querySelector('[data-testid="agent-oauth-client-ready"]')).not.toBeNull();
  });
});
