// @vitest-environment jsdom

import { useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CompanyProvider } from "../context/CompanyContext";
import { DialogProvider, useDialog } from "../context/DialogContext";
import { onboardingDraftStorage } from "../lib/onboarding-state";
import { OnboardingWizard } from "./OnboardingWizard";

/**
 * Sentry PAPERCLIP-FRONTEND-1R: "Maximum update depth exceeded" thrown from the
 * connect step's own field `onChange`.
 *
 * The step's probe-reset effect runs on every change to a typed field (API key,
 * model ID, command, ...). It used to call `setState(null)` even when nothing was
 * set, and that still schedules a render. When keystrokes arrive back to back,
 * each commit leaves that render pending, React counts the commit toward its
 * nested-update limit, and the 52nd character throws.
 *
 * Like `wizard-preview-main.tsx`, this stands the real wizard up by answering
 * its `fetch` calls, so the effect under test is the shipped one. Events are
 * dispatched outside `act`, so React schedules work as it does in a browser.
 */

const COMPANY = { id: "company-burst", name: "Initech", issuePrefix: "INI", status: "active" };
const SETUP_AGENT = {
  id: "agent-burst",
  companyId: COMPANY.id,
  name: "CEO",
  status: "paused",
  pauseReason: "setup",
  adapterType: "process",
  adapterConfig: {},
  runtimeConfig: {},
  metadata: { setupAdapterPending: true },
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function respond(pathname: string, method: string): Response {
  if (pathname.endsWith("/ai-connections")) return json({ currentUserId: "user-1", canManageConnections: true, connections: [] });
  if (pathname.endsWith("/agents")) return json(method === "POST" ? SETUP_AGENT : []);
  if (pathname.includes(`/agents/${SETUP_AGENT.id}`)) return json(SETUP_AGENT);
  if (pathname.endsWith("/secrets") || pathname.endsWith("/me/user-secrets")) return json([]);
  if (pathname.endsWith("/models") || pathname.endsWith("/environments")) return json([]);
  if (pathname.endsWith("/environments/capabilities")) return json({ sandboxProviders: {} });
  if (pathname.endsWith("/auth-signal")) return json({ status: "absent" });
  if (pathname.endsWith("/adapters")) {
    return json([["claude_local", "Claude Code"], ["codex_local", "Codex"]].map(([type, label]) => ({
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
let onWindowError: ((event: ErrorEvent) => void) | null = null;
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

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return respond(new URL(url, "http://localhost").pathname, (init?.method ?? "GET").toUpperCase());
  }) as typeof window.fetch;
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
  if (onWindowError) window.removeEventListener("error", onWindowError);
  onWindowError = null;
  Object.assign(onboardingDraftStorage, originalDraftStorage);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = originalActEnvironment;
});

describe("OnboardingWizard connect step typing", () => {
  it("accepts a long API key typed one character at a time without exceeding React's update depth", async () => {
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

    (await waitFor(() => button("Use API key instead"), "the API key link")).click();
    (await waitFor(() => button("ClaudeAPI key"), "the Claude API key tile")).click();
    const field = await waitFor(
      () => document.querySelector<HTMLInputElement>('input[aria-label="API key"]'),
      "the API key field",
    );

    // React reports an error thrown in an event listener as a window error
    // event, not to the caller.
    const reported: unknown[] = [];
    onWindowError = (event: ErrorEvent) => { reported.push(event.error); event.preventDefault(); };
    window.addEventListener("error", onWindowError);
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const key = "sk-ant-".padEnd(80, "x");
    // Back to back, with no task between keystrokes: the shape of fast typing,
    // key repeat, or a tool that enters text one character at a time.
    for (let length = 1; length <= key.length; length += 1) {
      setValue.call(field, key.slice(0, length));
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(reported.map(String)).toEqual([]);
    expect(document.querySelector<HTMLInputElement>('input[aria-label="API key"]')?.value).toBe(key);
  }, 20_000);
});
