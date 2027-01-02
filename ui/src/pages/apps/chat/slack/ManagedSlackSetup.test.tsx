// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatEndpoint } from "@/api/chatEndpoints";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { ManagedSlackSetup } from "./ManagedSlackSetup";

const authWindowMock = {
  reserve: vi.fn(),
  open: vi.fn(async () => ({ kind: "authorization" as const, url: "https://slack.com/oauth/v2/authorize" })),
  cancel: vi.fn(),
  fallback: null,
  fallbackUrl: null,
  windowRef: { current: null },
};

const apiMock = {
  slackSetupOptions: vi.fn(),
  provisionManagedSlack: vi.fn(),
  authorizeSlackManager: vi.fn(),
  get: vi.fn(),
};

vi.mock("@/hooks/useAuthorizationWindow", () => ({
  useAuthorizationWindow: () => authWindowMock,
}));

vi.mock("@/api/chatEndpoints", () => ({
  chatEndpointsApi: {
    slackSetupOptions: (...args: unknown[]) => apiMock.slackSetupOptions(...args),
    provisionManagedSlack: (...args: unknown[]) => apiMock.provisionManagedSlack(...args),
    authorizeSlackManager: (...args: unknown[]) => apiMock.authorizeSlackManager(...args),
    get: (...args: unknown[]) => apiMock.get(...args),
  },
}));

const GRANT_ID = "bf3b346f-30d1-4152-9f85-748144c92a23";

function makeEndpoint(overrides: Partial<ChatEndpoint["setup"]> = {}): ChatEndpoint {
  return {
    id: "7e8e41da-6db0-4d7d-9101-71d3a59f0668",
    companyId: "8b395da5-5593-58fb-8d9d-e2726a827b53",
    connectionId: "86a4a1cd-91c6-4e04-afea-9358cc13fa33",
    provider: "slack",
    assignedAgentId: "1cd0145a-6159-42b1-943c-33be025d2aec",
    assignedAgentName: "Codie",
    status: "verifying",
    setup: {
      slackSetupMethod: "managed",
      ...overrides,
    },
  } as unknown as ChatEndpoint;
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  apiMock.slackSetupOptions.mockResolvedValue({
    defaultMethod: "managed",
    managedAvailable: true,
    workspaces: [{ grantId: GRANT_ID, workspaceId: "T0AJCURFA5D", workspaceName: "Dotta", userId: "U0AKNLJ4BNU" }],
  });
  apiMock.provisionManagedSlack.mockResolvedValue({});
  apiMock.authorizeSlackManager.mockResolvedValue({
    authorizationUrl: "https://slack.com/oauth/v2/authorize?state=1",
    expiresAt: "2099-01-01T00:00:00.000Z",
  });
  apiMock.get.mockResolvedValue(makeEndpoint());
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
});

async function renderSetup(
  endpoint: ChatEndpoint,
  props: {
    autoStart?: boolean;
    onSaved?: (endpoint: ChatEndpoint) => void;
    onBusy?: (busy: boolean) => void;
  } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <ManagedSlackSetup
          endpoint={endpoint}
          stage="credentials"
          disabled={false}
          autoStart={props.autoStart}
          saveDetails={vi.fn(async () => {})}
          onSaved={props.onSaved ?? vi.fn()}
          onBusy={props.onBusy ?? vi.fn()}
          onManual={vi.fn()}
          onContinue={vi.fn()}
          onSaveExit={vi.fn()}
        />
      </QueryClientProvider>,
    );
  });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

describe("ManagedSlackSetup retry", () => {
  it("does not turn the pressed Retry button into Continue when managed setup becomes available", async () => {
    apiMock.slackSetupOptions.mockResolvedValueOnce({ defaultMethod: "automatic", managedAvailable: false, workspaces: [] });
    await renderSetup(makeEndpoint());
    const find = (label: string) => [...container.querySelectorAll("button")].find(b => b.textContent === label);
    const retry = find("Retry")!;

    await act(async () => { retry.click(); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

    expect(find("Continue")).toBeTruthy();
    expect(retry.isConnected).toBe(false);
    expect(apiMock.provisionManagedSlack).not.toHaveBeenCalled();
  });
});

describe("ManagedSlackSetup popup handling", () => {
  it("does not reserve a blank popup window when provisioning with an existing workspace grant", async () => {
    await renderSetup(makeEndpoint());
    const button = [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Continue"));
    expect(button).toBeTruthy();

    await act(async () => { button!.click(); });

    expect(apiMock.provisionManagedSlack).toHaveBeenCalledTimes(1);
    expect(authWindowMock.reserve).not.toHaveBeenCalled();
  });

  it("labels incomplete saved-installation retry as 'Retry connecting' without opening a blank popup", async () => {
    await renderSetup(makeEndpoint({
      slackRegistration: {
        status: "credentials_saved",
        appId: "A0CPNB2JTA9",
        managerGrantId: GRANT_ID,
        errorCode: "slack_configuration_incomplete",
        managementUrl: "https://api.slack.com/apps/A0CPNB2JTA9",
      },
    }));
    const button = [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Retry connecting"));
    expect(button).toBeTruthy();

    await act(async () => { button!.click(); });

    expect(apiMock.provisionManagedSlack).toHaveBeenCalledTimes(1);
    expect(authWindowMock.reserve).not.toHaveBeenCalled();
  });

  it("still reserves an authorization window when explicitly authorizing a new Slack workspace", async () => {
    await renderSetup(makeEndpoint());
    const connectAnother = [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Pick another workspace"));
    expect(connectAnother).toBeTruthy();

    await act(async () => { connectAnother!.click(); });

    expect(authWindowMock.reserve).toHaveBeenCalledTimes(1);
    expect(apiMock.authorizeSlackManager).toHaveBeenCalledTimes(1);
  });

  it("does not auto-provision when one Slack workspace is already connected so the user can choose or connect another", async () => {
    await renderSetup(makeEndpoint(), { autoStart: true });

    expect(apiMock.provisionManagedSlack).not.toHaveBeenCalled();
    expect(apiMock.authorizeSlackManager).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Add Codie to Dotta");
    expect(container.textContent).toContain("Not what you want?");
    expect(container.textContent).toContain("Pick another workspace");
    const maskSelector = ANALYTICS_MASK_CLASS.split(/\s+/).map(token => `.${token}`).join("");
    const avatar = container.querySelector('[data-slot="agent-avatar"]');
    expect(avatar).toBeTruthy();
    expect(avatar?.closest(maskSelector)).toBeTruthy();
    const avatarImg = avatar?.querySelector("img");
    expect(avatarImg).toBeTruthy();
    await act(async () => { avatarImg!.dispatchEvent(new Event("error")); });
    expect(avatar?.textContent?.trim()).toBeTruthy();
    expect(avatar?.closest(maskSelector)).toBeTruthy();
    expect(container.querySelector('img[src="/brands/apps/slack.svg"]')).toBeTruthy();
  });

  it("still auto-starts Slack workspace authorization when no workspace is connected yet", async () => {
    apiMock.slackSetupOptions.mockResolvedValue({
      defaultMethod: "managed",
      managedAvailable: true,
      workspaces: [],
    });
    await renderSetup(makeEndpoint(), { autoStart: true });

    expect(apiMock.authorizeSlackManager).toHaveBeenCalledTimes(1);
    expect(apiMock.provisionManagedSlack).not.toHaveBeenCalled();
  });

  it("does not auto-authorize after Continue fails with manager reauthorization and workspaces refresh to empty", async () => {
    let refreshFailed = false;
    apiMock.slackSetupOptions.mockImplementation(async () => ({
      defaultMethod: "managed",
      managedAvailable: true,
      workspaces: refreshFailed
        ? []
        : [{ grantId: GRANT_ID, workspaceId: "T0AJCURFA5D", workspaceName: "Dotta", userId: "U0AKNLJ4BNU" }],
    }));
    apiMock.provisionManagedSlack.mockImplementationOnce(async () => {
      refreshFailed = true;
      throw Object.assign(new Error("Reconnect your Slack workspace."), {
        status: 422,
        body: { error: "Reconnect your Slack workspace.", details: { code: "slack_manager_reauthorize" } },
      });
    });

    await renderSetup(makeEndpoint(), { autoStart: true });
    expect(apiMock.authorizeSlackManager).not.toHaveBeenCalled();

    const continueButton = [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Continue"));
    expect(continueButton).toBeTruthy();
    await act(async () => { continueButton!.click(); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

    // Failed provision + empty refreshed workspaces must wait for explicit Reconnect click.
    expect(apiMock.provisionManagedSlack).toHaveBeenCalledTimes(1);
    expect(apiMock.authorizeSlackManager).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Reconnect your Slack workspace.");

    const reconnectButton = [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Reconnect Slack workspace"));
    expect(reconnectButton).toBeTruthy();
    await act(async () => { reconnectButton!.click(); });

    expect(apiMock.authorizeSlackManager).toHaveBeenCalledTimes(1);
    expect(authWindowMock.reserve).toHaveBeenCalledTimes(1);
  });

  it("renders the centered animated connecting card with agent avatar and wait notice while connecting, then dismisses it when provisioning settles", async () => {
    let resolveProvision: (() => void) | undefined;
    apiMock.provisionManagedSlack.mockImplementationOnce(
      () => new Promise<Record<string, never>>(resolve => { resolveProvision = () => resolve({}); }),
    );
    const onSaved = vi.fn();
    const onBusy = vi.fn();

    await renderSetup(makeEndpoint(), { onSaved, onBusy });
    const continueButton = [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Continue"));
    expect(continueButton).toBeTruthy();

    await act(async () => { continueButton!.click(); });

    const statusCard = container.querySelector('[data-slot="card"][role="status"]');
    expect(statusCard).toBeTruthy();
    expect(statusCard?.textContent).toContain("Connecting");
    expect(statusCard?.textContent).toContain("Please don't close this window");
    const maskSelector = ANALYTICS_MASK_CLASS.split(/\s+/).map(token => `.${token}`).join("");
    const avatar = statusCard?.querySelector('[data-slot="agent-avatar"]');
    expect(avatar).toBeTruthy();
    expect(avatar?.closest(maskSelector)).toBeTruthy();
    expect(statusCard?.querySelector('img[src="/brands/apps/slack.svg"]')).toBeTruthy();
    expect(statusCard?.querySelector(".slack-connecting-track")).toBeTruthy();

    await act(async () => {
      resolveProvision?.();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

    expect(container.querySelector('[data-slot="card"][role="status"]')).toBeNull();
    expect(container.textContent).not.toContain("Please don't close this window");
    expect(container.textContent).toContain("Add Codie to Dotta");
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onBusy).toHaveBeenNthCalledWith(1, true);
    expect(onBusy).toHaveBeenLastCalledWith(false);
    const settledContinue = [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Continue"));
    expect(settledContinue?.disabled).toBe(false);
  });

  it("renders the animated card while a Slack app registration is creating", async () => {
    await renderSetup(makeEndpoint({
      slackRegistration: {
        status: "creating",
        managerGrantId: GRANT_ID,
      },
    }));

    const statusCard = container.querySelector('[data-slot="card"][role="status"]');
    expect(statusCard).toBeTruthy();
    expect(statusCard?.textContent).toContain("Setting up your Slack app");
    expect(statusCard?.textContent).toContain("Please don't close this window");
    expect(statusCard?.querySelector('[data-slot="agent-avatar"]')).toBeTruthy();
  });
});
