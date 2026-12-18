// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderAuthStep } from "./ProviderAuthStep";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  healthGet: vi.fn(),
  startLocalLogin: vi.fn(),
  checkLocalLogin: vi.fn(),
  submitLocalLoginCode: vi.fn(),
  cancelLocalLogin: vi.fn(),
  connectLocal: vi.fn(),
  listConnections: vi.fn(),
  createConnection: vi.fn(),
  setDefault: vi.fn(),
  loginResult: vi.fn(),
  authSignal: vi.fn(),
  cancelClaudeSetupTokenLogin: vi.fn(),
  cancelAdapterAuthLogin: vi.fn(),
  loginPanel: vi.fn(),
  savedKeys: {
    options: [] as Array<{ id: string; label: string; binding: unknown; aiConnection?: unknown }>,
    subscriptions: [] as Array<{ id: string; label: string; binding?: unknown; aiConnection?: unknown }>,
    loading: false,
    error: false,
  },
}));

vi.mock("@/api/health", () => ({ healthApi: { get: mocks.healthGet } }));
vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    startLocalLogin: mocks.startLocalLogin,
    checkLocalLogin: mocks.checkLocalLogin,
    submitLocalLoginCode: mocks.submitLocalLoginCode,
    cancelLocalLogin: mocks.cancelLocalLogin,
    connectLocal: mocks.connectLocal,
    list: mocks.listConnections,
    create: mocks.createConnection,
    setDefault: mocks.setDefault,
    loginResult: mocks.loginResult,
  },
}));
vi.mock("@/api/agents", () => ({
  agentsApi: {
    getAdapterAuthSignal: mocks.authSignal,
    getActiveAdapterAuthLoginSession: vi.fn().mockRejectedValue({ status: 404 }),
    getActiveClaudeSetupTokenLoginSession: vi.fn().mockRejectedValue({ status: 404 }),
    cancelClaudeSetupTokenLogin: mocks.cancelClaudeSetupTokenLogin,
    cancelAdapterAuthLogin: mocks.cancelAdapterAuthLogin,
  },
}));
vi.mock("../AgentConfigForm", () => ({
  AdapterLoginPanel: (props: Record<string, unknown>) => {
    mocks.loginPanel(props);
    return <div data-testid="mock-adapter-login-panel">Login prompt</div>;
  },
}));
vi.mock("../onboarding/SavedProviderKeySelect", () => ({
  SavedProviderKeySelect: ({
    options = [],
    value,
    onChange,
    label,
  }: {
    options?: Array<{ id: string; label: string }>;
    value: string;
    onChange: (id: string) => void;
    label?: string;
  }) => {
    if (options.length === 0) return null;
    return (
      <select
        aria-label={label ?? "Saved credential"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        {options.map((item) => (
          <option key={item.id} value={item.id}>
            {item.label}
          </option>
        ))}
        <option value="">New</option>
      </select>
    );
  },
  useSavedProviderKeys: () => ({
    options: mocks.savedKeys.options,
    subscriptions: mocks.savedKeys.subscriptions,
    loading: mocks.savedKeys.loading,
    error: mocks.savedKeys.error,
    storedLogin: { data: undefined, isPending: false, isError: false, isFetching: false },
  }),
}));

let root: Root;
let host: HTMLDivElement;

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.savedKeys.options = [];
  mocks.savedKeys.subscriptions = [];
  mocks.savedKeys.loading = false;
  mocks.savedKeys.error = false;
  mocks.authSignal.mockResolvedValue({ status: "absent" });
  mocks.cancelClaudeSetupTokenLogin.mockResolvedValue({});
  mocks.cancelAdapterAuthLogin.mockResolvedValue({});
  mocks.healthGet.mockResolvedValue({
    status: "ok",
    localAiLoginSupported: false,
    hostedGoogleAiLoginSupported: true,
  });
  mocks.startLocalLogin.mockResolvedValue({
    sessionId: "hosted-session-1",
    expiresAt: "2099-01-01T00:00:00Z",
  });
  mocks.checkLocalLogin.mockResolvedValue({
    status: "sign_in_required",
    authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=hosted-ui-state",
  });
  mocks.submitLocalLoginCode.mockResolvedValue({ ok: true });
  mocks.cancelLocalLogin.mockResolvedValue({});
  mocks.connectLocal.mockResolvedValue({ connectionId: "conn-1", grantId: "grant-1" });
  mocks.createConnection.mockResolvedValue({ connectionId: "conn-api-1", grantId: "grant-api-1" });
  mocks.setDefault.mockResolvedValue({});
  mocks.loginResult.mockResolvedValue({ connectionId: "conn-sub-1", grantId: "grant-sub-1" });
  mocks.listConnections.mockResolvedValue({
    currentUserId: "u1",
    canManageConnections: true,
    connections: [],
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

function buttonByText(label: string) {
  return Array.from(host.querySelectorAll("button")).find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label,
  );
}

describe("ProviderAuthStep inline subscription card and Connections", () => {
  it.each([
    ["claude_local", "Waiting for code…"],
    ["codex_local", "Waiting…"],
  ] as const)("keeps %s sign-in in the inline card and hides footer when configured", async (adapter, waiting) => {
    mocks.healthGet.mockResolvedValue({ localAiLoginSupported: true });
    mocks.checkLocalLogin.mockResolvedValue({
      status: "sign_in_required",
      authorizationUrl: "https://example.test/login",
      code: "TEST-CODE",
    });
    const client = makeClient();
    flushSync(() => {
      root.render(
        <QueryClientProvider client={client}>
          <ProviderAuthStep
            companyId="company-1"
            adapterType={adapter}
            environmentId="env-local"
            canLogin={false}
            localEnvironment
            hideFooterOnInlineSubscription
            hideBackButton
            onConnected={() => {}}
            managedAccount={{
              intent: {
                provider: adapter === "claude_local" ? "anthropic" : "openai",
                method: "subscription",
                name: "Test Account",
                ownership: "personal",
                agentIds: [],
                allAgents: true,
              },
              onComplete: vi.fn(),
            }}
          />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      const signIn = host.querySelector<HTMLAnchorElement>('a[href="https://example.test/login"]');
      expect(signIn?.textContent?.trim()).toBe("Sign in");
      expect(signIn?.target).toBe("_blank");
      expect(signIn?.relList.contains("noopener")).toBe(true);
      expect(signIn?.relList.contains("noreferrer")).toBe(true);
    });
    flushSync(() => host.querySelector<HTMLAnchorElement>('a[href="https://example.test/login"]')!.click());
    expect(buttonByText(waiting)?.disabled).toBe(true);
    expect(buttonByText("Next")).toBeUndefined();
    expect(buttonByText("Back")).toBeUndefined();
    const reopen = host.querySelector('a[href="https://example.test/login"]');
    expect(reopen?.textContent).toBe("Open sign-in link again");
  });

  it("auto-saves a ready local account and completes once", async () => {
    mocks.healthGet.mockResolvedValue({ localAiLoginSupported: true });
    mocks.checkLocalLogin.mockResolvedValue({ status: "ready" });
    const complete = vi.fn();
    const client = makeClient();
    flushSync(() => {
      root.render(
        <QueryClientProvider client={client}>
          <ProviderAuthStep
            companyId="company-1"
            adapterType="codex_local"
            environmentId="env-local"
            canLogin={false}
            localEnvironment
            onConnected={() => {}}
            managedAccount={{
              intent: {
                provider: "openai",
                method: "subscription",
                name: "Test Account",
                ownership: "personal",
                agentIds: [],
                allAgents: true,
              },
              onComplete: complete,
            }}
          />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
    expect(mocks.connectLocal).toHaveBeenCalledOnce();
  });
});

describe("ProviderAuthStep hosted Google Antigravity sign-in", () => {
  function renderAntigravity(localEnvironment: boolean) {
    const client = makeClient();
    flushSync(() => {
      root.render(
        <QueryClientProvider client={client}>
          <ProviderAuthStep
            companyId="company-1"
            adapterType="antigravity_runtime"
            environmentId="sandbox-env-1"
            canLogin={false}
            localEnvironment={localEnvironment}
            onBack={() => {}}
            onConnected={() => {}}
          />
        </QueryClientProvider>,
      );
    });
  }

  it("enables hosted Google redirect sign-in on non-local environments and opens auth via footer CTA", async () => {
    renderAntigravity(false);

    await vi.waitFor(() => expect(mocks.startLocalLogin).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(host.querySelector('input[aria-label="Antigravity authorization code or callback URL"]')).not.toBeNull(),
    );
    expect(host.querySelector('img[src="/brands/apps/antigravity.svg"]')).not.toBeNull();

    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    try {
      const signInCta = buttonByText("Sign in to Antigravity");
      expect(signInCta).toBeDefined();
      expect(signInCta!.disabled).toBe(false);
      flushSync(() => signInCta!.click());
      expect(openSpy).toHaveBeenCalledWith(
        "https://accounts.google.com/o/oauth2/v2/auth?state=hosted-ui-state",
        "_blank",
        "noreferrer,noopener",
      );
    } finally {
      openSpy.mockRestore();
    }
  });

  it("turns footer CTA into Start sign in when Google sign-in expires and retries on click", async () => {
    mocks.checkLocalLogin
      .mockResolvedValueOnce({
        status: "expired",
        error: "Google sign-in did not complete. Start sign-in again.",
      })
      .mockResolvedValueOnce({
        status: "sign_in_required",
        authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=retried-state",
      });
    renderAntigravity(false);

    await vi.waitFor(() =>
      expect(host.textContent).toContain("Google sign-in did not complete. Start sign-in again."),
    );
    const startSignInCta = buttonByText("Start sign in");
    expect(startSignInCta).toBeDefined();
    expect(buttonByText("Restart sign-in")).toBeUndefined();

    flushSync(() => startSignInCta!.click());
    await vi.waitFor(() => expect(mocks.startLocalLogin).toHaveBeenCalledTimes(2));
    expect(mocks.startLocalLogin).toHaveBeenLastCalledWith(
      "company-1",
      expect.objectContaining({ provider: "google", method: "subscription", restart: true }),
    );
  });

  it("still exposes the redirect paste field on remote private hosts where local login is also supported", async () => {
    mocks.healthGet.mockResolvedValue({
      status: "ok",
      localAiLoginSupported: true,
      hostedGoogleAiLoginSupported: true,
    });
    renderAntigravity(true);

    await vi.waitFor(() => expect(mocks.startLocalLogin).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(host.querySelector('input[aria-label="Antigravity authorization code or callback URL"]')).not.toBeNull(),
    );
    expect(host.textContent).toContain("127.0.0.1");
  });

  it.each(["claude_local", "codex_local"] as const)("keeps local login disabled for %s on hosted instances", async (adapterType) => {
    const client = makeClient();
    flushSync(() => {
      root.render(
        <QueryClientProvider client={client}>
          <ProviderAuthStep
            companyId="company-1"
            adapterType={adapterType}
            environmentId="sandbox-env-1"
            canLogin={false}
            localEnvironment={false}
            onConnected={() => {}}
          />
        </QueryClientProvider>,
      );
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(mocks.startLocalLogin).not.toHaveBeenCalled();
    expect(host.textContent).toContain("does not support browser sign-in");
  });
});

describe("ProviderAuthStep agent computer login", () => {
  it("holds sign-in back while the computer is preparing, then starts it once ready", async () => {
    const client = makeClient();
    const render = (loginHostPending: boolean) => {
      flushSync(() => {
        root.render(
          <QueryClientProvider client={client}>
            <ProviderAuthStep
              companyId="company-1"
              adapterType="claude_local"
              environmentId="computer-env-1"
              canLogin
              requiresAgent
              agentId="agent-1"
              loginHostPending={loginHostPending}
              onBack={() => {}}
              onConnected={() => {}}
            />
          </QueryClientProvider>,
        );
      });
    };

    render(true);
    await vi.waitFor(() =>
      expect(host.textContent).toContain("Sign-in starts when your agent’s computer is ready."),
    );
    expect(mocks.loginPanel).not.toHaveBeenCalled();

    render(false);
    await vi.waitFor(() => expect(mocks.loginPanel).toHaveBeenCalled());
    expect(mocks.loginPanel.mock.calls.at(-1)?.[0]).toMatchObject({
      requiresAgent: true,
      agentId: "agent-1",
      environmentId: "computer-env-1",
      autoStart: true,
    });
  });
});

describe("ProviderAuthStep mode switching, smart default, and saved credentials", () => {
  it("hides saved credentials when allowSavedCredentials is false (Onboarding)", () => {
    mocks.savedKeys.options = [{ id: "k1", label: "Saved Claude key", binding: { type: "user_secret_ref" } }];
    mocks.savedKeys.subscriptions = [{ id: "s1", label: "Saved Claude sub" }];
    const client = makeClient();
    flushSync(() => {
      root.render(
        <QueryClientProvider client={client}>
          <ProviderAuthStep
            companyId="company-1"
            adapterType="claude_local"
            environmentId="sandbox-1"
            canLogin
            allowSavedCredentials={false}
            onConnected={() => {}}
          />
        </QueryClientProvider>,
      );
    });
    expect(host.querySelector("select")).toBeNull();
    expect(mocks.loginPanel).toHaveBeenCalled();
    expect(buttonByText("Use API key instead")).toBeDefined();
  });

  it("uses smart default (API key when saved key exists and no subscription) when allowSavedCredentials is true", () => {
    mocks.savedKeys.options = [{ id: "k1", label: "Saved Claude key", binding: { type: "user_secret_ref" } }];
    const client = makeClient();
    flushSync(() => {
      root.render(
        <QueryClientProvider client={client}>
          <ProviderAuthStep
            companyId="company-1"
            adapterType="claude_local"
            environmentId="sandbox-1"
            canLogin
            allowSavedCredentials
            onConnected={() => {}}
          />
        </QueryClientProvider>,
      );
    });
    expect(host.querySelector("select")?.value).toBe("k1");
    expect(buttonByText("Use saved API key")).toBeDefined();
    expect(buttonByText("Use subscription instead")).toBeDefined();
  });

  it("preserves the pasted API key when switching providers via Switch to <Provider>", () => {
    const client = makeClient();
    let currentAdapter: "claude_local" | "codex_local" = "codex_local";
    const render = () => {
      flushSync(() => {
        root.render(
          <QueryClientProvider client={client}>
            <ProviderAuthStep
              companyId="company-1"
              adapterType={currentAdapter}
              environmentId="sandbox-1"
              canLogin
              initialMethod="api"
              availableAdapterTypes={new Set(["claude_local", "codex_local"])}
              onSwitchProvider={(target) => {
                currentAdapter = target as "claude_local" | "codex_local";
                render();
              }}
              onConnected={() => {}}
            />
          </QueryClientProvider>,
        );
      });
    };
    render();
    const input = host.querySelector<HTMLInputElement>('input[aria-label="API key"]')!;
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "sk-ant-api03-switched-key",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const switchBtn = buttonByText("Switch to Anthropic")!;
    expect(switchBtn).toBeDefined();
    flushSync(() => switchBtn.click());
    expect(currentAdapter).toBe("claude_local");
    const nextInput = host.querySelector<HTMLInputElement>('input[aria-label="API key"]')!;
    expect(nextInput.value).toBe("sk-ant-api03-switched-key");
  });

  it("calls setDefault when setAsDefaultOnCreate is true (Onboarding) and skips it when false (New Agent)", async () => {
    const client = makeClient();
    const onConnected = vi.fn();
    flushSync(() => {
      root.render(
        <QueryClientProvider client={client}>
          <ProviderAuthStep
            companyId="company-1"
            adapterType="claude_local"
            environmentId="sandbox-1"
            canLogin={false}
            initialMethod="api"
            setAsDefaultOnCreate
            onConnected={onConnected}
          />
        </QueryClientProvider>,
      );
    });
    const input = host.querySelector<HTMLInputElement>('input[aria-label="API key"]')!;
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "sk-ant-api03-default-key",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    flushSync(() => buttonByText("Connect")!.click());
    await vi.waitFor(() => expect(onConnected).toHaveBeenCalledOnce());
    expect(mocks.setDefault).toHaveBeenCalledWith("company-1", "grant-api-1");
  });
});

describe("ProviderAuthStep live-refresh subscription race (0d5ce488045)", () => {
  it("auto-continues once when a live ai-connections refresh adds a new subscription before panel onConnected", async () => {
    const client = makeClient();
    const onConnected = vi.fn();
    const render = () => {
      flushSync(() => {
        root.render(
          <QueryClientProvider client={client}>
            <ProviderAuthStep
              companyId="company-1"
              adapterType="codex_local"
              environmentId="sandbox-1"
              canLogin
              allowSavedCredentials
              onConnected={onConnected}
            />
          </QueryClientProvider>,
        );
      });
    };

    render();
    expect(mocks.loginPanel).toHaveBeenCalled();
    const panelProps = mocks.loginPanel.mock.calls.at(-1)![0] as {
      onPromptReady?: (url: string | null) => void;
      onConnected?: (sessionId?: string) => void;
    };
    flushSync(() => panelProps.onPromptReady?.("https://auth.openai.example/device"));

    // Live refresh brings in the newly created subscription before panel.onConnected fires.
    mocks.savedKeys.subscriptions = [
      {
        id: "new-sub-1",
        label: "My ChatGPT subscription",
        aiConnection: { provider: "openai", method: "subscription", mode: "responsible_user" },
      },
    ];
    render();

    await vi.waitFor(() => expect(onConnected).toHaveBeenCalledTimes(1));
    expect(onConnected).toHaveBeenCalledWith({
      env: {},
      aiConnection: { provider: "openai", method: "subscription", mode: "responsible_user" },
    });
    // Panel stays mounted and a late onConnected must not double-fire.
    flushSync(() => panelProps.onConnected?.("session-1"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onConnected).toHaveBeenCalledTimes(1);
  });

  it("auto-continues once when panel onConnected fires before a live refresh arrives", async () => {
    const client = makeClient();
    const onConnected = vi.fn();
    const render = () => {
      flushSync(() => {
        root.render(
          <QueryClientProvider client={client}>
            <ProviderAuthStep
              companyId="company-1"
              adapterType="codex_local"
              environmentId="sandbox-1"
              canLogin
              allowSavedCredentials
              onConnected={onConnected}
            />
          </QueryClientProvider>,
        );
      });
    };

    render();
    const panelProps = mocks.loginPanel.mock.calls.at(-1)![0] as {
      onConnected?: (sessionId?: string) => void;
    };
    flushSync(() => panelProps.onConnected?.("session-2"));
    await vi.waitFor(() => expect(onConnected).toHaveBeenCalledTimes(1));

    mocks.savedKeys.subscriptions = [
      {
        id: "new-sub-2",
        label: "My ChatGPT subscription",
        aiConnection: { provider: "openai", method: "subscription", mode: "responsible_user" },
      },
    ];
    render();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onConnected).toHaveBeenCalledTimes(1);
  });

  it("waits for saved credentials before starting local login", async () => {
    mocks.savedKeys.loading = true;
    mocks.healthGet.mockResolvedValue({ localAiLoginSupported: true });
    const client = makeClient();
    flushSync(() => {
      root.render(
        <QueryClientProvider client={client}>
          <ProviderAuthStep
            companyId="company-1"
            adapterType="codex_local"
            environmentId="local"
            localEnvironment
            canLogin={false}
            allowSavedCredentials
            onConnected={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(client.isFetching()).toBe(0));
    expect(host.textContent).toContain("Checking saved subscriptions");
    expect(mocks.startLocalLogin).not.toHaveBeenCalled();
    expect(mocks.authSignal).not.toHaveBeenCalled();
  });

  it("does not auto-continue when a saved subscription already existed on mount", async () => {
    mocks.savedKeys.subscriptions = [
      {
        id: "existing-sub-1",
        label: "Existing OpenAI subscription",
        aiConnection: { provider: "openai", method: "subscription", mode: "responsible_user" },
      },
    ];
    const client = makeClient();
    const onConnected = vi.fn();
    flushSync(() => {
      root.render(
        <QueryClientProvider client={client}>
          <ProviderAuthStep
            companyId="company-1"
            adapterType="codex_local"
            environmentId="sandbox-1"
            canLogin
            allowSavedCredentials
            onConnected={onConnected}
          />
        </QueryClientProvider>,
      );
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(onConnected).not.toHaveBeenCalled();
    expect(buttonByText("Use saved subscription")?.disabled).toBe(false);
    expect(mocks.loginPanel).not.toHaveBeenCalled();
    expect(mocks.authSignal).not.toHaveBeenCalled();

    const select = host.querySelector("select")!;
    const choose = (value: string) => flushSync(() => {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    choose("");
    const panel = mocks.loginPanel.mock.calls.at(-1)![0];
    flushSync(() => panel.onPromptReady("https://example.test/login"));
    expect(host.querySelector("[data-testid=mock-adapter-login-panel]")).not.toBeNull();
    choose("existing-sub-1");
    expect(host.querySelector("[data-testid=mock-adapter-login-panel]")).toBeNull();
    expect(buttonByText("Use saved subscription")?.disabled).toBe(false);
  });
});

describe("ProviderAuthStep cancellation, retry CTA, and draft invalidation", () => {
  it("cancels the active remote login session directly on Back and notifies onSessionCancelled", async () => {
    const client = makeClient();
    const onBack = vi.fn();
    const onSessionCancelled = vi.fn();
    flushSync(() => {
      root.render(
        <QueryClientProvider client={client}>
          <ProviderAuthStep
            companyId="company-1"
            adapterType="codex_local"
            environmentId="sandbox-1"
            canLogin
            onBack={onBack}
            onSessionCancelled={onSessionCancelled}
            onConnected={() => {}}
          />
        </QueryClientProvider>,
      );
    });
    const panelProps = mocks.loginPanel.mock.calls.at(-1)![0] as {
      onSessionChange?: (sessionId: string | null) => void;
    };
    flushSync(() => panelProps.onSessionChange?.("session-abc"));
    flushSync(() => buttonByText("Back")!.click());

    expect(onBack).toHaveBeenCalledOnce();
    expect(onSessionCancelled).toHaveBeenCalledWith("session-abc");
    expect(mocks.cancelAdapterAuthLogin).toHaveBeenCalledWith("company-1", "codex_local", "session-abc");
  });

  it("shows an enabled Connect button when local subscription is ready but external verification fails", async () => {
    mocks.healthGet.mockResolvedValue({ localAiLoginSupported: true });
    mocks.checkLocalLogin.mockResolvedValue({ status: "ready" });
    const onConnected = vi.fn();
    const client = makeClient();
    const render = (externalError: string | null) => {
      flushSync(() => {
        root.render(
          <QueryClientProvider client={client}>
            <ProviderAuthStep
              companyId="company-1"
              adapterType="claude_local"
              environmentId="env-local"
              canLogin={false}
              localEnvironment
              externalError={externalError}
              onBack={() => {}}
              onConnected={onConnected}
            />
          </QueryClientProvider>,
        );
      });
    };

    render(null);
    await vi.waitFor(() => expect(onConnected).toHaveBeenCalledTimes(1));
    render("The claude CLI was not found on this host.");

    const connectBtn = buttonByText("Connect");
    expect(connectBtn).toBeDefined();
    expect(connectBtn!.disabled).toBe(false);
    flushSync(() => connectBtn!.click());

    await vi.waitFor(() => expect(onConnected).toHaveBeenCalledTimes(2));
    expect(mocks.connectLocal).toHaveBeenCalledTimes(1);
  });

  it("fires onDraftChanged when switching credential mode or editing the API key", () => {
    const client = makeClient();
    const onDraftChanged = vi.fn();
    flushSync(() => {
      root.render(
        <QueryClientProvider client={client}>
          <ProviderAuthStep
            companyId="company-1"
            adapterType="claude_local"
            environmentId="env-local"
            canLogin={false}
            onDraftChanged={onDraftChanged}
            onConnected={() => {}}
          />
        </QueryClientProvider>,
      );
    });

    flushSync(() => buttonByText("Use API key instead")!.click());
    expect(onDraftChanged).toHaveBeenCalledTimes(1);

    const input = host.querySelector('input[type="password"], input[aria-label="API key"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    flushSync(() => {
      setter.call(input, "sk-ant-api03-newkey1234567890");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(onDraftChanged).toHaveBeenCalledTimes(2);
  });

  it("keeps an admitted remote login active when disabled flickers back to true", () => {
    const client = makeClient();
    const render = (disabled: boolean) => {
      flushSync(() => {
        root.render(
          <QueryClientProvider client={client}>
            <ProviderAuthStep
              companyId="company-1"
              adapterType="claude_local"
              environmentId="sandbox-1"
              canLogin
              disabled={disabled}
              onConnected={() => {}}
            />
          </QueryClientProvider>,
        );
      });
    };

    render(true);
    expect(mocks.loginPanel.mock.calls.at(-1)?.[0]).toMatchObject({ active: false });

    render(false);
    expect(mocks.loginPanel.mock.calls.at(-1)?.[0]).toMatchObject({ active: true });

    render(true);
    expect(mocks.loginPanel.mock.calls.at(-1)?.[0]).toMatchObject({ active: true });
  });

  it("holds a completed remote login until disabled clears before delivering onConnected", async () => {
    const client = makeClient();
    const onConnected = vi.fn().mockResolvedValue(undefined);
    const render = (disabled: boolean) => {
      flushSync(() => {
        root.render(
          <QueryClientProvider client={client}>
            <ProviderAuthStep
              companyId="company-1"
              adapterType="claude_local"
              environmentId="sandbox-1"
              canLogin
              disabled={disabled}
              onConnected={onConnected}
            />
          </QueryClientProvider>,
        );
      });
    };

    render(false);
    render(true);

    const panelProps = mocks.loginPanel.mock.calls.at(-1)?.[0] as {
      active?: boolean;
      onConnected?: (sessionId?: string) => void;
    };
    expect(panelProps.active).toBe(true);

    flushSync(() => panelProps.onConnected?.("session-held-1"));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(onConnected).not.toHaveBeenCalled();

    render(false);
    await vi.waitFor(() => expect(onConnected).toHaveBeenCalledTimes(1));
    expect(onConnected).toHaveBeenCalledWith(
      expect.objectContaining({
        storedSessionId: "session-held-1",
      }),
    );
  });
});
