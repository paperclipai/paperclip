// @vitest-environment jsdom

import { useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CompanyProvider } from "../context/CompanyContext";
import { DialogProvider, useDialog } from "../context/DialogContext";
import { dashboardOnboardingOptions, resetOnboardingOffers } from "../lib/onboarding-auto-open";
import { onboardingDraftStorage } from "../lib/onboarding-state";
import { OnboardingWizard } from "./OnboardingWizard";

const COMPANY = { id: "company-skip", name: "Initech", issuePrefix: "INI", status: "active" };
const SETUP_AGENT = {
  id: "agent-held",
  companyId: COMPANY.id,
  name: "CEO",
  role: "ceo",
  status: "paused",
  pauseReason: "setup",
  adapterType: "process",
  adapterConfig: {},
  runtimeConfig: {},
  metadata: { setupAdapterPending: true },
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let agentSaved = false;
let requests: string[] = [];

function respond(pathname: string, method: string): Response {
  if (pathname.endsWith("/agents")) {
    if (method === "POST") {
      agentSaved = true;
      return json(SETUP_AGENT);
    }
    return json(agentSaved ? [SETUP_AGENT] : []);
  }
  if (pathname.includes(`/agents/${SETUP_AGENT.id}`)) return json(SETUP_AGENT);
  if (pathname.endsWith("/ai-connections")) return json({ currentUserId: "user-1", canManageConnections: true, connections: [] });
  if (pathname.endsWith("/secrets") || pathname.endsWith("/me/user-secrets")) return json([]);
  if (pathname.endsWith("/models") || pathname.endsWith("/environments")) return json([]);
  if (pathname.endsWith("/environments/capabilities")) return json({ sandboxProviders: {} });
  if (pathname.endsWith("/adapters")) {
    return json([["claude_local", "Claude Code"], ["process", "Process"]].map(([type, label]) => ({
      type, label, defaultRunner: "legacy", source: "builtin", modelsCount: 0, loaded: true, disabled: false,
      capabilities: {
        supportsInstructionsBundle: true, supportsSkills: true, supportsLocalAgentJwt: true,
        requiresMaterializedRuntimeSkills: false, supportsAcp: true,
      },
    })));
  }
  if (pathname.endsWith("/companies")) return json(method === "POST" ? COMPANY : [COMPANY]);
  return json({});
}

const originalFetch = window.fetch;
const originalDraftStorage = { ...onboardingDraftStorage };
const originalActEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
let draft: string | null = null;
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let openFromDashboard: (() => void) | null = null;

async function waitFor<T>(read: () => T | null | undefined | false, label: string): Promise<T> {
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

const enabledSkip = () => waitFor(() => {
  const candidate = button("Skip for now");
  return candidate && !candidate.disabled ? candidate : null;
}, "an enabled skip button");

const agentCreates = () => requests.filter((request) => request === `POST /api/companies/${COMPANY.id}/agents`).length;

/** Stands in for the dashboard: its automatic offer on load and its "Create one here" action. */
function DashboardSetupAction() {
  const { openOnboarding } = useDialog();
  useEffect(() => {
    openFromDashboard = () => openOnboarding({ initialStep: 3, companyId: COMPANY.id });
    const agents = agentSaved ? [SETUP_AGENT as Pick<Agent, "id" | "companyId" | "pauseReason" | "status">] : [];
    const offer = dashboardOnboardingOptions(COMPANY.id, agents, draft);
    if (offer) openOnboarding(offer);
  }, [openOnboarding]);
  return null;
}

function loadDashboard() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  root.render(
    <MemoryRouter initialEntries={["/INI/dashboard"]}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <CompanyProvider>
          <DialogProvider>
            <DashboardSetupAction />
            <OnboardingWizard />
          </DialogProvider>
        </CompanyProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  agentSaved = false;
  requests = [];
  draft = null;
  resetOnboardingOffers();
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const { pathname } = new URL(url, "http://localhost");
    requests.push(`${method} ${pathname}`);
    return respond(pathname, method);
  }) as typeof window.fetch;
  onboardingDraftStorage.read = () => draft;
  onboardingDraftStorage.write = (value) => { draft = value; };
  onboardingDraftStorage.clear = () => { draft = null; };
});

afterEach(() => {
  root?.unmount();
  root = null;
  container?.remove();
  container = null;
  openFromDashboard = null;
  document.body.innerHTML = "";
  window.fetch = originalFetch;
  Object.assign(onboardingDraftStorage, originalDraftStorage);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = originalActEnvironment;
});

describe("OnboardingWizard skip for now", () => {
  it("closes after a provisional agent is saved and resumes that agent from the dashboard", async () => {
    loadDashboard();

    // The naming step saves a provisional agent held in setup as soon as it opens.
    await waitFor(() => agentCreates() === 1, "the provisional agent");
    (await enabledSkip()).click();

    // Skipping closes the wizard without hiring anything else...
    await waitFor(() => !button("Skip for now"), "the wizard to close");
    expect(agentCreates()).toBe(1);
    // ...and keeps the held agent's identity so its setup can be finished later.
    expect(JSON.parse(draft ?? "null")).toMatchObject({
      createdCompanyId: COMPANY.id,
      setupAgentId: SETUP_AGENT.id,
    });

    // Adding an agent later resumes the held record instead of creating a second one.
    const resumeReads = () => requests.filter((request) => request.endsWith(`/agents/${SETUP_AGENT.id}`)).length;
    const readsBefore = resumeReads();
    openFromDashboard!();
    await waitFor(() => button("Skip for now"), "the wizard to reopen");
    await waitFor(() => resumeReads() > readsBefore, "the held agent to be resumed");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(agentCreates()).toBe(1);
  }, 20_000);

  it("asks for the name again when the page reloads after skipping without one", async () => {
    loadDashboard();
    await waitFor(() => agentCreates() === 1, "the provisional agent");
    (await enabledSkip()).click();
    await waitFor(() => !button("Skip for now"), "the wizard to close");

    root!.unmount();
    container!.remove();
    loadDashboard();

    await waitFor(() => document.getElementById("onboarding-agent-name"), "the naming step");
    await enabledSkip();
    expect(agentCreates()).toBe(1);
  }, 20_000);
});
