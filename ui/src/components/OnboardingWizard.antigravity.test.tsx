// @vitest-environment jsdom

import { useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ANTIGRAVITY_GENERATED_MODEL_CATALOG } from "@paperclipai/shared";
import { CompanyProvider } from "../context/CompanyContext";
import { DialogProvider, useDialog } from "../context/DialogContext";
import { onboardingDraftStorage } from "../lib/onboarding-state";
import { OnboardingWizard } from "./OnboardingWizard";

const COMPANY = { id: "company-ag", name: "Antigravity Labs", issuePrefix: "AGL", status: "active" };
const SETUP_AGENT = {
  id: "agent-ag",
  companyId: COMPANY.id,
  name: "CEO",
  status: "paused",
  pauseReason: "setup",
  adapterType: "process",
  adapterConfig: {},
  runtimeConfig: {},
  metadata: { setupAdapterPending: true },
};
const LOCAL_ENV = { id: "env-local", name: "Local", driver: "local", isDefault: true, config: {} };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface RecordedCall {
  method: string;
  pathname: string;
  search: string;
  body: Record<string, unknown> | null;
}

const originalFetch = window.fetch;
const originalDraftStorage = { ...onboardingDraftStorage };
const originalActEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function waitFor<T>(read: () => T | null | undefined, label: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function button(label: string) {
  return [...document.querySelectorAll("button")]
    .find((candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent?.trim()) === label);
}

function OpenOnConnectStep() {
  const { openOnboarding } = useDialog();
  useEffect(() => {
    openOnboarding({ initialStep: 4, companyId: COMPANY.id });
  }, [openOnboarding]);
  return null;
}

function mountWizard() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  root.render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <CompanyProvider>
          <DialogProvider>
            <OpenOnConnectStep />
            <OnboardingWizard />
          </DialogProvider>
        </CompanyProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

function createFetchMock(options: {
  includeAntigravity?: boolean;
  connections?: Array<Record<string, unknown>>;
  discoveredModels?: Array<{ id: string; label: string }>;
  failFirstHire?: boolean;
} = {}) {
  const calls: RecordedCall[] = [];
  const includeAntigravity = options.includeAntigravity ?? true;
  const connections = options.connections ?? [];
  const discoveredModels = options.discoveredModels ?? [
    { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
  ];
  let hireAttempts = 0;

  const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    const rawBody = typeof init?.body === "string" ? init.body : null;
    const body = rawBody ? JSON.parse(rawBody) as Record<string, unknown> : null;
    calls.push({ method, pathname: url.pathname, search: url.search, body });

    if (url.pathname.endsWith("/health")) {
      return json({
        status: "ok",
        deploymentMode: "local_trusted",
        localAiLoginSupported: true,
        hostedGoogleAiLoginSupported: true,
      });
    }
    if (url.pathname.endsWith("/ai-connections")) {
      if (method === "POST") {
        return json({ id: "conn-google-1", grantId: "grant-google-1", provider: "google", method: "api_key" }, 201);
      }
      return json({ currentUserId: "user-1", canManageConnections: true, connections });
    }
    if (url.pathname.includes("/ai-connections/local/attempts")) {
      return json({ sessionId: "local-ag-1", expiresAt: "2099-01-01T00:00:00.000Z" });
    }
    if (url.pathname.endsWith("/ai-connections/local/check")) {
      return connections.length > 0
        ? json({ status: "ready", accountLabel: "ag@example.com" })
        : json({
            status: "sign_in_required",
            authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=test",
          });
    }
    if (url.pathname.endsWith("/ai-connections/local") && method === "POST") {
      return json({ connectionId: "conn-google-sub", grantId: "grant-google-sub" }, 201);
    }
    if (url.pathname.includes("/ai-connections/") && url.pathname.endsWith("/default")) {
      return json({ ok: true });
    }
    if (url.pathname.endsWith("/agent-hires") && method === "POST") {
      hireAttempts += 1;
      if (options.failFirstHire && hireAttempts === 1) {
        return json({ error: "Temporary hire failure" }, 500);
      }
      return json({
        agent: {
          ...SETUP_AGENT,
          status: "idle",
          pauseReason: null,
          adapterType: body?.adapterType ?? "paperclip_runner",
          adapterConfig: body?.adapterConfig ?? {},
        },
      }, 201);
    }
    if (url.pathname.endsWith("/agents")) return json(method === "POST" ? SETUP_AGENT : []);
    if (url.pathname.includes(`/agents/${SETUP_AGENT.id}`)) return json(SETUP_AGENT);
    if (url.pathname.endsWith("/secrets") || url.pathname.endsWith("/me/user-secrets")) return json([]);
    if (url.pathname.endsWith("/environments")) return json([LOCAL_ENV]);
    if (url.pathname.endsWith("/environments/capabilities")) return json({ sandboxProviders: {} });
    if (url.pathname.endsWith("/auth-signal")) return json({ status: "absent" });
    if (url.pathname.endsWith("/test-environment") && method === "POST") {
      return json({
        adapterType: "paperclip_runner",
        status: "pass",
        testedAt: new Date().toISOString(),
        checks: [{ code: "antigravity_metadata_verified", level: "info", message: "Verified." }],
      });
    }
    if (url.pathname.includes("/adapters/paperclip_runner/models")) {
      return json(discoveredModels);
    }
    if (url.pathname.endsWith("/models")) return json([]);
    if (url.pathname.endsWith("/adapters")) {
      return json([
        {
          type: "claude_local", label: "Claude Code", defaultRunner: "legacy", source: "builtin",
          modelsCount: 0, loaded: true, disabled: false, supportedRunners: ["legacy"],
          capabilities: { supportsInstructionsBundle: true, supportsSkills: true, supportsLocalAgentJwt: true, requiresMaterializedRuntimeSkills: false, supportsAcp: true },
        },
        {
          type: "codex_local", label: "Codex", defaultRunner: "legacy", source: "builtin",
          modelsCount: 0, loaded: true, disabled: false, supportedRunners: ["legacy"],
          capabilities: { supportsInstructionsBundle: true, supportsSkills: true, supportsLocalAgentJwt: true, requiresMaterializedRuntimeSkills: false, supportsAcp: true },
        },
        ...(includeAntigravity ? [{
          type: "paperclip_runner", label: "Paperclip Runner", defaultRunner: "paperclip", source: "builtin",
          modelsCount: 0, loaded: true, disabled: false, supportedRunners: ["paperclip"],
          supportedAdapters: ["claude_local", "codex_local", "antigravity_runtime"],
        }] : []),
      ]);
    }
    if (url.pathname.endsWith("/companies")) return json(method === "POST" ? COMPANY : [COMPANY]);
    return json({});
  }) as typeof window.fetch;

  return { fetchMock, calls };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  let draft: string | null = JSON.stringify({ createdCompanyId: COMPANY.id, agentName: "CEO", step: 4 });
  onboardingDraftStorage.read = () => draft;
  onboardingDraftStorage.write = (value) => { draft = value; };
  onboardingDraftStorage.clear = () => { draft = null; };
});

afterEach(() => {
  root?.unmount();
  root = null;
  container?.remove();
  container = null;
  document.body.innerHTML = "";
  window.fetch = originalFetch;
  Object.assign(onboardingDraftStorage, originalDraftStorage);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = originalActEnvironment;
});

describe("OnboardingWizard Antigravity integration", () => {
  it("shows Antigravity tile with brand icon when paperclip_runner supports antigravity_runtime", async () => {
    const { fetchMock } = createFetchMock({ includeAntigravity: true });
    window.fetch = fetchMock;
    mountWizard();

    const agTile = await waitFor(() => button("Antigravity"), "the Antigravity tile");
    expect(agTile.querySelector('img[src="/brands/apps/antigravity.svg"]')).not.toBeNull();
    expect(button("Claude")).toBeTruthy();
    expect(button("OpenAI")).toBeTruthy();
  });

  it("hides Antigravity tile when paperclip_runner is unavailable", async () => {
    const { fetchMock } = createFetchMock({ includeAntigravity: false });
    window.fetch = fetchMock;
    mountWizard();

    await waitFor(() => button("Claude"), "the Claude tile");
    expect(button("Antigravity")).toBeUndefined();
  });

  it("connects and hires an Antigravity agent with a Gemini API key", async () => {
    const { fetchMock, calls } = createFetchMock({ includeAntigravity: true });
    window.fetch = fetchMock;
    mountWizard();

    (await waitFor(() => button("Antigravity"), "the Antigravity tile")).click();
    (await waitFor(() => button("Use API key instead"), "the API key link")).click();

    const field = await waitFor(
      () => document.querySelector<HTMLInputElement>('input[aria-label="API key"]'),
      "the API key input",
    );
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setValue.call(field, "AIzaSyTestOnboardingKey123456");
    field.dispatchEvent(new Event("input", { bubbles: true }));

    const connectBtn = await waitFor(
      () => {
        const candidate = button("Connect");
        return candidate && !candidate.disabled ? candidate : null;
      },
      "enabled Connect button",
    );
    connectBtn.click();

    const hireCall = await waitFor(
      () => calls.find((c) => c.method === "POST" && c.pathname.endsWith("/agent-hires")),
      "the hire API call",
    );
    const testCall = calls.find((c) => c.method === "POST" && c.pathname.endsWith("/adapters/paperclip_runner/test-environment"));
    expect(testCall).toBeTruthy();
    expect(testCall?.body?.adapterConfig).toMatchObject({
      provider: "acpx",
      acpxAgent: "antigravity",
      acpxPermissionMode: "approve-all",
      lifecycleMode: "per_turn",
      model: ANTIGRAVITY_GENERATED_MODEL_CATALOG.apiKey.defaultModelId,
    });
    expect(hireCall.body?.adapterType).toBe("paperclip_runner");
    expect(hireCall.body?.adapterConfig).toMatchObject({
      provider: "acpx",
      acpxAgent: "antigravity",
      model: ANTIGRAVITY_GENERATED_MODEL_CATALOG.apiKey.defaultModelId,
    });
  }, 20_000);

  it("preserves the Antigravity model when retrying Connect after a failed API-key hire", async () => {
    const { fetchMock, calls } = createFetchMock({ includeAntigravity: true, failFirstHire: true });
    window.fetch = fetchMock;
    mountWizard();

    (await waitFor(() => button("Antigravity"), "the Antigravity tile")).click();
    (await waitFor(() => button("Use API key instead"), "the API key link")).click();

    const field = await waitFor(
      () => document.querySelector<HTMLInputElement>('input[aria-label="API key"]'),
      "the API key input",
    );
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setValue.call(field, "AIzaSyTestRetryKey123456");
    field.dispatchEvent(new Event("input", { bubbles: true }));

    const connectBtn = await waitFor(
      () => {
        const candidate = button("Connect");
        return candidate && !candidate.disabled ? candidate : null;
      },
      "enabled Connect button",
    );
    connectBtn.click();

    await waitFor(
      () => calls.filter((c) => c.method === "POST" && c.pathname.endsWith("/agent-hires")).length >= 1,
      "first failed hire call",
    );
    const retryBtn = await waitFor(
      () => {
        const candidate = button("Connect");
        return candidate && !candidate.disabled ? candidate : null;
      },
      "re-enabled Connect button after failed hire",
    );
    retryBtn.click();

    const hireCalls = await waitFor(
      () => {
        const list = calls.filter((c) => c.method === "POST" && c.pathname.endsWith("/agent-hires"));
        return list.length >= 2 ? list : null;
      },
      "second hire call",
    );
    expect(hireCalls[1]?.body?.adapterConfig).toMatchObject({
      provider: "acpx",
      acpxAgent: "antigravity",
      model: ANTIGRAVITY_GENERATED_MODEL_CATALOG.apiKey.defaultModelId,
    });
  }, 20_000);

  it("discovers account models and hires an Antigravity agent with an existing Google subscription", async () => {
    const { fetchMock, calls } = createFetchMock({
      includeAntigravity: true,
      connections: [{
        id: "conn-google-sub",
        grantId: "grant-google-sub",
        companyId: COMPANY.id,
        provider: "google",
        method: "subscription",
        ownership: "personal",
        ownerUserId: "user-1",
        name: "My Antigravity subscription",
        status: "connected",
        isDefault: true,
      }],
      discoveredModels: [{ id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" }],
    });
    window.fetch = fetchMock;
    mountWizard();

    (await waitFor(() => button("Antigravity"), "the Antigravity tile")).click();

    const hireCall = await waitFor(
      () => calls.find((c) => c.method === "POST" && c.pathname.endsWith("/agent-hires")),
      "the subscription hire API call",
    );
    const modelsCall = calls.find((c) => c.method === "GET" && c.pathname.includes("/adapters/paperclip_runner/models"));
    expect(modelsCall).toBeTruthy();
    expect(modelsCall?.search).toContain("acpxAgent=antigravity");
    expect(hireCall.body?.adapterType).toBe("paperclip_runner");
    expect(hireCall.body?.adapterConfig).toMatchObject({
      provider: "acpx",
      acpxAgent: "antigravity",
      model: "gemini-4-neon-medium",
    });
  }, 20_000);
});
