// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { api } from "@/api/client";
import { copyTextToClipboard } from "@/lib/clipboard";
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from "@/lib/connectivity";
import { createAppQueryClient } from "@/lib/query-client";
import type { ExternalAgentPreset } from "./ExternalAgentInviteContent";
import { ExternalAgentInviteDialog } from "./ExternalAgentInviteDialog";
import { ExternalAgentInviteContent, MuseConnectionChecks } from "./ExternalAgentInviteContent";
import { Dialog } from "../ui/dialog";
import { DuetRunnerConnection } from "../DuetConnectionPanel";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  current: true,
  userId: "user-1",
  getExperimental: vi.fn(),
  createDotInvite: vi.fn(),
  getDotConnection: vi.fn(),
  pairDot: vi.fn(),
  resumeMuse: vi.fn(),
  getMuseConnection: vi.fn(),
  pairMuse: vi.fn(),
  verifyMuse: vi.fn(),
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompany: { id: "company-1", name: "Acme" } }),
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: mocks.getExperimental,
  },
}));

vi.mock("@/api/dotInvitations", () => ({
  dotInvitationsApi: {
    create: mocks.createDotInvite,
    connection: mocks.getDotConnection,
    pair: mocks.pairDot,
    retry: vi.fn(),
  },
}));

vi.mock("@/api/museInvitations", () => ({
  museInvitationsApi: {
    resume: mocks.resumeMuse,
    connection: mocks.getMuseConnection,
    pair: mocks.pairMuse,
    verify: mocks.verifyMuse,
    create: vi.fn(),
  },
}));

vi.mock("@/api/access", () => ({
  accessApi: {
    createCompanyInvite: vi.fn(),
    getInviteOnboarding: vi.fn(),
  },
}));

vi.mock("@/lib/clipboard", () => ({ copyTextToClipboard: vi.fn(async () => {}) }));

vi.mock("@/api/companies-query", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/api/companies-query")>(),
  useAccountIdentity: () => ({ userId: mocks.userId, current: mocks.current, settled: true, failed: false }),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => (
    <a href={to} {...props}>{children}</a>
  ),
}));

async function flushReact() {
  for (let index = 0; index < 5; index += 1) {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  }
  flushSync(() => {});
}

describe("ExternalAgentInviteDialog hiddenSettings copy", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.current = true;
    mocks.userId = "user-1";
    sessionStorage.clear();
    host = document.createElement("div");
    document.body.appendChild(host);
  });

  afterEach(() => {
    flushSync(() => root?.unmount());
    vi.useRealTimers();
    vi.restoreAllMocks();
    root = null;
    host.remove();
  });

  async function renderDialog({
    experimental,
    hiddenSettings,
    initialPreset = null,
    initialDuetName,
    store,
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  }: {
    experimental: Record<string, unknown>;
    hiddenSettings?: string[];
    initialPreset?: ExternalAgentPreset | null;
    initialDuetName?: string;
    client?: QueryClient;
    store?: ConnectivityStore;
  }) {
    mocks.getExperimental.mockResolvedValue(experimental);
    if (hiddenSettings !== undefined) {
      client.setQueryData(queryKeys.health, { status: "ok", hiddenSettings });
    }
    root = createRoot(host);
    const dialog = <QueryClientProvider client={client}>
      <ExternalAgentInviteDialog
        companyId="company-1"
        initialPreset={initialPreset}
        initialDuetName={initialDuetName}
        onClose={vi.fn()}
        onBack={vi.fn()}
      />
    </QueryClientProvider>;
    flushSync(() => root!.render(store ? <ConnectivityProvider store={store}>{dialog}</ConnectivityProvider> : dialog));
    await flushReact();
    return client;
  }

  const dotButton = () => Array.from(document.querySelectorAll("button")).find(button => button.textContent?.includes("Your Dot in ChatGPT"));
  const dotCopyPrompt = () => document.querySelector<HTMLButtonElement>('button[aria-label="Copy setup prompt"]');
  const replaceDotPrompt = () => Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Create a new prompt");
  const advancePairingClock = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  function mockDotPairing(firstExpiry = new Date(Date.now() + 30_000).toISOString()) {
    const first = { bindingId: "pending-1", pairingCode: "first-code", expiresAt: firstExpiry };
    const next = { bindingId: "pending-2", pairingCode: "second-code", expiresAt: new Date(Date.now() + 300_000).toISOString() };
    let activePrompt: typeof first | null = null;
    mocks.createDotInvite.mockResolvedValue({ agent: { id: "agent-1" } });
    mocks.getDotConnection.mockImplementation(async () => ({
      enabled: true,
      resourceUrl: "https://paperclip.example/mcp/runner",
      canConfigureConnection: true,
      binding: activePrompt && { id: activePrompt.bindingId, status: "pairing", pairingOperatorId: "user-1", pairingExpiresAt: activePrompt.expiresAt },
    }));
    mocks.pairDot.mockImplementation(async (_companyId, _agentId, replaceBindingId) => {
      expect(replaceBindingId).toBe(activePrompt?.bindingId);
      activePrompt = activePrompt ? next : first;
      return activePrompt;
    });
    return { first, next, active: () => activePrompt, setActive: (prompt: typeof first | null) => { activePrompt = prompt; } };
  }

  it("preserves a live Dot prompt across a remount until replacement is requested", async () => {
    const pairing = mockDotPairing();
    const chooseDot = async () => {
      await renderDialog({ experimental: { enableOpenAiDot: true } });
      dotButton()!.click();
      await flushReact();
    };

    await chooseDot();
    expect(dotCopyPrompt()).not.toBeNull();
    expect(pairing.active()).toEqual(pairing.first);
    flushSync(() => root?.unmount());
    root = null;

    await chooseDot();
    expect(pairing.active()).toEqual(pairing.first);
    expect(dotCopyPrompt()).toBeNull();
    const replace = replaceDotPrompt();
    expect(replace?.disabled).toBe(false);
    replace!.click();
    await flushReact();

    expect(pairing.active()).toEqual(pairing.next);
    expect(dotCopyPrompt()).not.toBeNull();
  });

  it.each(["current", "replaced"] as const)("handles local expiry when the Dot prompt is %s", async (status) => {
    const client = await renderDialog({ experimental: { enableOpenAiDot: true } });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const pairing = mockDotPairing();
    flushSync(() => dotButton()!.click());
    await advancePairingClock(100);
    await advancePairingClock(100);
    expect(dotCopyPrompt()).not.toBeNull();

    if (status === "replaced") {
      pairing.setActive(pairing.next);
      await act(async () => { await client.invalidateQueries({ queryKey: ["dot-binding", "company-1", "agent-1"] }); });
      await advancePairingClock(100);
      expect(dotCopyPrompt()).toBeNull();
    }
    await advancePairingClock(30_000);
    await advancePairingClock(100);
    await advancePairingClock(100);

    expect(pairing.active()).toEqual(pairing.next);
    expect(mocks.pairDot).toHaveBeenCalledTimes(status === "current" ? 2 : 1);
    if (status === "current") {
      expect(mocks.pairDot).toHaveBeenLastCalledWith("company-1", "agent-1", pairing.first.bindingId);
      expect(dotCopyPrompt()).not.toBeNull();
    } else {
      expect(dotCopyPrompt()).toBeNull();
      expect(replaceDotPrompt()?.disabled).toBe(false);
    }
  });

  it.each(["expired", "invalid"] as const)("requires explicit recovery when a new Dot code's expiry is %s", async (expiry) => {
    await renderDialog({ experimental: { enableOpenAiDot: true } });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const pairing = mockDotPairing(expiry === "expired" ? new Date(Date.now() - 2_500).toISOString() : "invalid");
    flushSync(() => dotButton()!.click());
    await advancePairingClock(100);
    await advancePairingClock(100);
    await advancePairingClock(100);

    expect(pairing.active()).toEqual(pairing.first);
    expect(mocks.pairDot).toHaveBeenCalledTimes(1);
    expect(dotCopyPrompt()).toBeNull();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Check your device’s date and time");
    const replace = replaceDotPrompt();
    expect(replace?.disabled).toBe(false);
    flushSync(() => replace!.click());
    await advancePairingClock(100);
    await advancePairingClock(100);

    expect(pairing.active()).toEqual(pairing.next);
    expect(mocks.pairDot).toHaveBeenLastCalledWith("company-1", "agent-1", pairing.first.bindingId);
    expect(dotCopyPrompt()).not.toBeNull();
  });

  it("can create a fresh Dot prompt after another tab revokes the pending code during replacement", async () => {
    const pairing = mockDotPairing();
    pairing.setActive(pairing.first);
    mocks.pairDot.mockImplementationOnce(async () => {
      pairing.setActive(null);
      throw new Error("This invitation changed. Refresh before creating a new prompt.");
    }).mockImplementationOnce(async () => {
      pairing.setActive(pairing.next);
      return pairing.next;
    });
    await renderDialog({ experimental: { enableOpenAiDot: true } });
    dotButton()!.click();
    await flushReact();

    replaceDotPrompt()!.click();
    await flushReact();
    expect(pairing.active()).toBeNull();
    expect(mocks.pairDot).toHaveBeenCalledTimes(1);
    expect(mocks.pairDot).toHaveBeenLastCalledWith("company-1", "agent-1", pairing.first.bindingId);
    expect(replaceDotPrompt()?.disabled).toBe(false);

    replaceDotPrompt()!.click();
    await flushReact();
    expect(pairing.active()).toEqual(pairing.next);
    expect(mocks.pairDot).toHaveBeenLastCalledWith("company-1", "agent-1", undefined);
    expect(dotCopyPrompt()).not.toBeNull();
  });

  it.each([
    ["terminating", "Paperclip is terminating this agent"],
    ["cleaning_up", "Paperclip is cleaning up this agent"],
    ["rejected", "This agent’s hire was rejected"],
  ])("retires the existing Dot prompt when its invite becomes %s", async (agentLifecycleState, message) => {
    const pairing = mockDotPairing();
    const client = await renderDialog({ experimental: { enableOpenAiDot: true } });
    dotButton()!.click();
    await vi.waitFor(() => expect(dotCopyPrompt()).not.toBeNull());
    mocks.getDotConnection.mockResolvedValue({ enabled: true, resourceUrl: "https://paperclip.example/mcp/runner",
      agentStatus: "terminated", agentLifecycleState, canConfigureConnection: false,
      binding: { id: pairing.first.bindingId, status: "pairing", pairingOperatorId: "user-1", pairingExpiresAt: pairing.first.expiresAt } });
    await client.invalidateQueries({ queryKey: ["dot-binding"] });
    await vi.waitFor(() => expect(document.body.textContent).toContain(message));
    expect(dotCopyPrompt()).toBeNull();
    expect(document.body.textContent).not.toContain("Resume this agent before connecting Dot");
    expect(document.body.textContent).not.toContain("Set up the plugin manually");
    expect(mocks.createDotInvite).toHaveBeenCalledOnce();
    expect(mocks.pairDot).toHaveBeenCalledOnce();
    const reads = mocks.getDotConnection.mock.calls.length;
    button("Check status")!.click();
    await vi.waitFor(() => expect(mocks.getDotConnection.mock.calls.length).toBeGreaterThan(reads));
    expect(mocks.createDotInvite).toHaveBeenCalledOnce();
    expect(mocks.pairDot).toHaveBeenCalledOnce();
    expect(copyTextToClipboard).not.toHaveBeenCalled();
  });

  it("reports a failed recheck without offering setup from a cached blocked Dot invitation", async () => {
    mocks.createDotInvite.mockResolvedValue({ agent: { id: "agent-1", status: "terminated" } });
    mocks.getDotConnection.mockResolvedValue({ enabled: true, resourceUrl: "https://paperclip.example/mcp/runner",
      agentStatus: "terminated", agentLifecycleState: "cleaning_up", canConfigureConnection: false, binding: null });
    const client = await renderDialog({ experimental: { enableOpenAiDot: true } });
    dotButton()!.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Paperclip is cleaning up this agent"));
    mocks.getDotConnection.mockRejectedValue(new Error("Connection temporarily unavailable"));
    await client.invalidateQueries({ queryKey: ["dot-binding"] });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Connection updates paused"));
    expect(button("Check status")?.disabled).toBe(false);
    expect(document.body.textContent).not.toContain("Set up the plugin manually");
    expect(dotCopyPrompt()).toBeNull();
    expect(mocks.createDotInvite).toHaveBeenCalledOnce();
    expect(mocks.pairDot).not.toHaveBeenCalled();
  });

  it("replaces Done with resubscription guidance if Dot expires in the open invitation", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setInterval", "clearInterval"] });
    const connection = { enabled: true, resourceUrl: "https://paperclip.example/mcp/runner",
      agentStatus: "idle", agentLifecycleState: "ready", canConfigureConnection: true };
    const binding = { id: "paired-1", status: "ready", connected: true, generation: 2, companyId: "company-1", agentId: "agent-1" };
    const ready = { ...connection, binding: { ...binding, subscriptionVerified: true, subscriptionExpiresInMs: 60_000 } };
    mocks.createDotInvite.mockResolvedValue({ agent: { id: "agent-1" } });
    mocks.getDotConnection.mockResolvedValueOnce(ready)
      .mockResolvedValueOnce({ ...connection, binding: { ...binding, subscriptionVerified: false, subscriptionExpired: true,
        subscriptionRenewalOperatorId: "user-1", hasPendingChallenge: true } })
      .mockResolvedValue(ready);
    const store = createConnectivityStore({ browserOnline: true, probe: async () => ({ reachable: true }) });
    await renderDialog({ experimental: { enableOpenAiDot: true }, store });
    Array.from(document.querySelectorAll("button")).find(button => button.textContent?.includes("Your Dot in ChatGPT"))!.click();
    await flushReact();
    expect(document.body.textContent).toContain("Done");
    const approvalNotice = "Dot may ask for approval in ChatGPT before reading a task or document.";
    expect(document.body.textContent).toContain(approvalNotice);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(mocks.getDotConnection).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await flushReact();
    expect(document.body.textContent).toContain("Task updates enabled: needs attention");
    expect(document.body.textContent).toContain("Send the renewal prompt to your connected Dot.");
    expect(document.body.textContent).not.toContain(approvalNotice);
    expect(document.body.textContent).not.toContain("Done");
    expect(document.body.textContent).not.toContain("Set up the plugin manually");
    expect(document.querySelector('footer button[aria-label="Copy renewal prompt"]')).not.toBeNull();
    await act(async () => store.setBrowserOnline(false));
    expect(document.querySelector('footer button[aria-label="Copy renewal prompt"]')).toBeNull();
    await act(async () => store.setBrowserOnline(true));
    await vi.advanceTimersByTimeAsync(2500);
    await flushReact();
    expect(document.body.textContent).toContain("Done");
    expect(document.body.textContent).toContain(approvalNotice);
    expect(document.querySelector('footer button[aria-label="Copy renewal prompt"]')).toBeNull();
    expect(mocks.pairDot).not.toHaveBeenCalled();
  });

  it("leads a new Dot user through the plugin steps before one setup message", async () => {
    const resourceUrl = "https://paperclip.example/mcp/runner";
    mocks.createDotInvite.mockResolvedValue({ agent: { id: "agent-1" } });
    mocks.getDotConnection.mockResolvedValueOnce({ enabled: true, resourceUrl, canConfigureConnection: true, binding: null });
    const expiresAt = new Date(Date.now() + 300_000).toISOString();
    mocks.getDotConnection.mockResolvedValue({ enabled: true, resourceUrl, canConfigureConnection: true,
      binding: { id: "pending-1", status: "pairing", pairingOperatorId: "user-1", pairingExpiresAt: expiresAt } });
    mocks.pairDot.mockResolvedValue({ bindingId: "pending-1", pairingCode: "fake-code", expiresAt });
    const store = createConnectivityStore({ browserOnline: true, probe: async () => ({ reachable: true }) });
    const client = await renderDialog({ experimental: { enableOpenAiDot: true }, store });
    Array.from(document.querySelectorAll("button")).find(button => button.textContent?.includes("Your Dot in ChatGPT"))!.click();
    await flushReact();

    expect(document.querySelector('button[aria-label="Copy setup prompt"]')).not.toBeNull();
    expect(document.querySelector<HTMLDetailsElement>("[role=dialog] details")?.open).toBe(false);
    expect(document.querySelector<HTMLAnchorElement>("footer a")?.href).toBe("https://chatgpt.com/plugins");
    const guide = document.querySelector('[aria-label="Add the plugin in ChatGPT"]');
    expect(guide?.querySelector("a")?.href).toBe("https://chatgpt.com/plugins");
    expect(guide?.textContent).toContain("Add custom MCP server");
    expect(guide?.textContent).toContain(resourceUrl);
    expect(guide?.textContent).toContain("accept ChatGPT’s custom server warning");
    expect(guide?.textContent).toContain("reuse it");
    expect(guide?.textContent).not.toContain("fake-code");

    const authorized = { enabled: true, resourceUrl, canConfigureConnection: true,
      binding: { id: "pending-1", generation: 2, status: "connected", connected: true, subscriptionVerified: false, setupVerification: "available" } };
    mocks.getDotConnection.mockResolvedValue(authorized);
    await client.invalidateQueries({ queryKey: ["dot-binding", "company-1", "agent-1"] });
    await flushReact();

    const finish = () => document.querySelector<HTMLButtonElement>('[role="dialog"] footer button[aria-label="Copy setup message"]');
    expect(finish()).toBeTruthy();
    expect(document.querySelector('[role="dialog"] details')).toBeNull();
    expect(document.body.textContent).toContain("Send this setup message in your Dot conversation");
    expect(document.body.textContent).not.toContain("Enter the one-use code");
    expect(document.querySelector('button[aria-label="Copy setup prompt"]')).toBeNull();
    expect(copyTextToClipboard).not.toHaveBeenCalled();
    await act(async () => store.setBrowserOnline(false));
    expect(finish()).toBeNull();
    await act(async () => store.setBrowserOnline(true));

    mocks.getDotConnection.mockResolvedValue({ ...authorized, binding: { ...authorized.binding,
      subscriptionVerified: true, hasPendingChallenge: true, challengeExpiresAt: new Date(Date.now() + 300_000).toISOString() } });
    await client.invalidateQueries({ queryKey: ["dot-binding", "company-1", "agent-1"] });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Test event confirmed: in progress"));
    expect(finish()).toBeTruthy();
    expect(document.querySelectorAll('button[aria-label="Copy setup message"]')).toHaveLength(1);
    expect(document.querySelector('[role="dialog"] details')).toBeNull();
    flushSync(() => finish()!.click());
    await vi.waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledOnce());
    const prompt = vi.mocked(copyTextToClipboard).mock.calls[0]![0];
    for (const value of ["companyId=company-1", "agentId=agent-1", "responsibleUser.id=user-1", "bindingId=pending-1", "generation=2",
      "paperclip_dot_capabilities", "paperclip_dot_inbox", "paperclip.dot.mailbox_updated", "paperclip_dot_confirm_event"]) {
      expect(prompt).toContain(value);
    }
    expect(prompt).not.toMatch(/fake-code|pairing code|paperclip_dot_pair|https?:/i);
    expect(prompt).toContain("last cursor for this exact binding and generation (after=0 if none)");
    expect(prompt).toContain("first call paperclip_dot_inbox with after set to the event’s mailboxItemId minus 1");
    expect(prompt).toContain("While accepted work is open, save its cursor and drain from that cursor instead");
    expect(prompt).toContain("Continue with nextCursor while a page has 50 items, because pendingOffer is only on the final page.");
    expect(prompt).not.toContain("drain from your last cursor");
    expect(mocks.pairDot).toHaveBeenCalledOnce();
    mocks.getDotConnection.mockResolvedValue({ enabled: true, resourceUrl, canConfigureConnection: true,
      binding: { id: "pending-1", generation: 2, status: "connected", connected: true, subscriptionVerified: false, setupVerification: "operator_required" } });
    await client.invalidateQueries({ queryKey: ["dot-binding", "company-1", "agent-1"] });
    await vi.waitFor(() => expect(document.body.textContent).toContain("person who paired"));
    expect(document.querySelector('button[aria-label="Copy setup message"]')).toBeNull();
  });

  it("completes a manual Dot invitation with one chat prompt after consent, even after reopening", async () => {
    const { first } = mockDotPairing();
    const experimental = { enableOpenAiDot: true };
    await renderDialog({ experimental });
    dotButton()!.click();
    await flushReact();

    const code = () => document.querySelector<HTMLButtonElement>('section button[aria-label="Copy pairing code"]');
    const finish = () => document.querySelector<HTMLButtonElement>('footer button[aria-label="Copy setup message"]');
    expect(code()).toBeTruthy();
    expect(document.body.textContent).not.toContain(first.pairingCode);
    vi.mocked(copyTextToClipboard).mockRejectedValueOnce(new Error("Clipboard denied"));
    flushSync(() => code()!.click());
    await vi.waitFor(() => expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Pairing code"]')?.value).toBe(first.pairingCode));
    expect(copyTextToClipboard).toHaveBeenCalledExactlyOnceWith(first.pairingCode);

    flushSync(() => root?.unmount());
    root = null;
    mocks.getDotConnection.mockResolvedValue({ enabled: true, canConfigureConnection: true, agentStatus: "paused",
      resourceUrl: "https://paperclip.example/mcp/runner",
      binding: { id: first.bindingId, generation: 2, status: "connected", connected: true, setupVerification: "available" } });
    const client = await renderDialog({ experimental });
    dotButton()!.click();
    await flushReact();

    expect(code()).toBeNull();
    expect(finish()).toBeTruthy();
    expect(dotCopyPrompt()).toBeNull();
    flushSync(() => finish()!.click());
    await vi.waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledTimes(2));
    const prompt = vi.mocked(copyTextToClipboard).mock.calls[1]![0];
    for (const value of [`bindingId=${first.bindingId}`, "generation=2", "responsibleUser.id=user-1", "keep the agent’s current",
      "paperclip_dot_confirm_event", "paperclip_dot_set_avatar", "I also authorize checking task status",
      "includeAssignment:true", "get any approval required", "Never schedule inbox polling"]) {
      expect(prompt).toContain(value);
    }
    expect(prompt.indexOf("I also authorize checking task status")).toBeGreaterThan(prompt.indexOf("generation=2"));
    expect(prompt.indexOf("I also authorize checking task status")).toBeLessThan(prompt.indexOf("If already ready"));
    expect(prompt).not.toMatch(/first-code|One-use pairing code|paperclip_dot_pair|https?:/i);
    expect(mocks.createDotInvite).toHaveBeenCalledOnce();
    expect(mocks.pairDot).toHaveBeenCalledOnce();

    mocks.getDotConnection.mockResolvedValue({ enabled: true, canConfigureConnection: true, agentStatus: "paused",
      resourceUrl: "https://paperclip.example/mcp/runner",
      binding: { id: "replacement", generation: 3, status: "connected", connected: true, setupVerification: "available" } });
    await client.invalidateQueries({ queryKey: ["dot-binding", "company-1", "agent-1"] });
    await flushReact();
    flushSync(() => finish()!.click());
    await vi.waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledTimes(3));
    expect(vi.mocked(copyTextToClipboard).mock.calls[2]![0]).toContain("bindingId=replacement and generation=3");
  });

  it("does not expose an obsolete code from the manual guide when a different tab replaces the pairing", async () => {
    const pairing = mockDotPairing();
    await renderDialog({ experimental: { enableOpenAiDot: true } });
    dotButton()!.click();
    await flushReact();

    const code = document.querySelector<HTMLButtonElement>('section button[aria-label="Copy pairing code"]');
    expect(code).toBeTruthy();
    pairing.setActive(pairing.next);
    flushSync(() => code!.click());
    await vi.waitFor(() => expect(replaceDotPrompt()).toBeTruthy());
    expect(copyTextToClipboard).not.toHaveBeenCalled();
    expect(document.querySelector('[aria-label="Pairing code"]')).toBeNull();
    expect(document.body.textContent).not.toContain(pairing.first.pairingCode);
    expect(mocks.pairDot).toHaveBeenCalledOnce();
  });

  const duetSettings = { enableClaudeDuet: true, enableNativeRunner: true };
  const duetApi = "/companies/company-1/duet-invitations";
  const bindingApi = "/companies/company-1/agents/leo/duet-binding";
  const agent = { id: "leo", name: "Leo", status: "idle" };
  const binding = { id: "first", providerKind: "claude_duet", connected: false, status: "pairing", wakeVerified: false };
  const connection = { enabled: true, resourceUrl: "https://qa.example/mcp/runner", agentStatus: "idle",
    agentLifecycleState: "verifying", canConfigureConnection: true, canManageBinding: true };
  const button = (text: string) => [...document.body.querySelectorAll("button")].find(el =>
    el.getAttribute("aria-label") === text || el.textContent?.startsWith(text));

  it.each([
    { enableClaudeDuet: false, enableNativeRunner: true },
    { enableClaudeDuet: true, enableNativeRunner: false },
  ])("withholds Duet invites without both prerequisites (%o)", async experimental => {
    await renderDialog({ experimental, hiddenSettings: [] });
    expect(button("Hermes")).toBeDefined();
    expect(button("Claude Duet")).toBeUndefined();
  });

  it("invites a named Duet, separates consent from the chat prompt and waits for a verified, ready binding", async () => {
    const code = "d".repeat(32);
    let status = "none";
    let bindingId = binding.id;
    let ready = false;
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    vi.spyOn(api, "get").mockImplementation(async path => {
      if (path === duetApi) return null;
      if (path !== bindingApi) throw Error("Unexpected read");
      return { ...connection, agentLifecycleState: ready ? "ready" : "verifying",
        binding: status === "none" ? null : { ...binding, id: bindingId, status, connected: status !== "pairing",
          pairingOperatorId: status === "pairing" ? "user-1" : undefined, pairingExpiresAt: expiresAt } };
    });
    const post = vi.spyOn(api, "post").mockImplementation(async path => {
      if (path === duetApi) return { agent, approvalId: null, binding: null };
      if (path !== bindingApi) throw Error("Unexpected write");
      status = "pairing";
      return { bindingId: binding.id, pairingCode: code, expiresAt };
    });
    const client = await renderDialog({ experimental: duetSettings, hiddenSettings: [] });
    expect(button("Claude Duet")).toBeDefined();
    flushSync(() => button("Claude Duet")!.click());
    await vi.waitFor(() => expect(document.querySelector("input")).not.toBeNull());
    expect(document.body.textContent).toContain("one connector per server URL");
    expect(document.body.textContent).toContain("separate Claude account");
    expect(document.body.textContent).toContain("other members can see the connector");
    expect(document.body.textContent).toContain("Each member signs in separately");
    expect(document.querySelector('a[href="https://claude.ai/customize/connectors"]')).not.toBeNull();
    const input = document.querySelector("input")!;
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Leo");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    flushSync(() => button("Continue")!.click());
    await vi.waitFor(() => expect(button("Copy pairing code")).toBeDefined());
    expect(post).toHaveBeenCalledWith(duetApi, { name: "Leo" });
    expect(post).toHaveBeenCalledWith(bindingApi, { replaceBindingId: undefined });
    expect(document.querySelector('a[href="https://claude.ai/customize/connectors"]')).not.toBeNull();
    expect(document.body.textContent).toContain("leave it connected");
    expect(document.body.textContent).toContain("Claude’s OAuth client");
    expect(document.body.textContent).toContain("shared credentials");
    expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe(code);
    expect(JSON.stringify(client.getQueryCache().getAll().map(q => q.state.data))).not.toContain(code);
    expect(JSON.stringify(client.getMutationCache().getAll().map(m => m.state))).not.toContain(code);
    expect(button("Done")).toBeUndefined();
    // Another tab replaced the pending code. Do not invalidate its new code on the next refresh.
    bindingId = "second";
    await client.invalidateQueries();
    await vi.waitFor(() => expect(button("Create new code")).toBeDefined());
    expect(document.body.textContent).toContain("another tab");
    expect(document.body.textContent).not.toContain("Your code was replaced or expired");
    expect(button("Copy pairing code")).toBeUndefined();
    expect(post).toHaveBeenCalledTimes(2);
    status = "connected";
    await client.invalidateQueries();
    await vi.waitFor(() => expect(button("Copy verification prompt")).toBeDefined());
    expect(button("Copy pairing code")).toBeUndefined();
    expect(document.querySelector('a[href="https://claude.ai/duet"]')).not.toBeNull();
    flushSync(() => button("Copy verification prompt")!.click());
    const prompt = vi.mocked(copyTextToClipboard).mock.calls.at(-1)?.[0];
    expect(prompt).toContain("paperclip_duet_capabilities");
    expect(prompt).toContain('paperclip_duet_connect with {"companyId":"company-1","agentId":"leo"}');
    expect(prompt!.indexOf("paperclip_duet_capabilities")).toBeLessThan(prompt!.indexOf("paperclip_duet_connect"));
    expect(document.querySelector('a[href="/agents/leo/runtime"]')?.textContent).toBe("Runtime settings");
    expect(prompt).not.toContain(code);
    expect(button("Done")).toBeUndefined();
    status = "ready";
    await client.invalidateQueries();
    await vi.waitFor(() => expect(button("Copy verification prompt")).toBeUndefined());
    expect(button("Copy recheck prompt")).toBeDefined();
    expect(button("Done")).toBeUndefined();
    ready = true;
    await client.invalidateQueries();
    await vi.waitFor(() => expect(button("Done")?.disabled).toBe(false));
    expect(button("Copy pickup prompt")).toBeDefined();
    flushSync(() => button("Copy pickup prompt")!.click());
    const pickup = vi.mocked(copyTextToClipboard).mock.calls.at(-1)?.[0];
    expect(pickup).toContain("paperclip_duet_pick_up");
    expect(pickup).toContain("paperclip_duet_inbox");
    expect(pickup).toContain("pendingPickup.runId");
    expect(pickup).toContain("ready is true");
    expect(pickup).toContain(agent.id);
    expect(pickup).not.toContain(code);
    expect(post).toHaveBeenCalledTimes(2);
  });

  const openDuet = () => renderDialog({
    experimental: duetSettings, initialPreset: "claude_duet", initialDuetName: agent.name, hiddenSettings: [],
    client: createAppQueryClient({ connectivity: createConnectivityStore({ browserOnline: true }) }),
  });

  function mockDuetPairing(lifetime = 900_000) {
    let current: (typeof binding & { pairingExpiresAt: string }) | null = null;
    const get = vi.spyOn(api, "get").mockImplementation(async path => {
      if (path === duetApi) return current && { agent, approvalId: null, binding: current };
      if (path !== bindingApi) throw Error("Unexpected read");
      return { ...connection, binding: current && mocks.userId === "user-1" ? { ...current, pairingOperatorId: "user-1" } : current };
    });
    const post = vi.spyOn(api, "post").mockImplementation(async path => {
      if (path === duetApi) return { agent, approvalId: null, binding: null };
      if (path !== bindingApi) throw Error("Unexpected write");
      const expiresAt = new Date(Date.now() + lifetime).toISOString();
      current = { ...binding, id: current ? "replacement" : "first", pairingExpiresAt: expiresAt };
      return { bindingId: current.id, pairingCode: current.id.repeat(4), expiresAt };
    });
    function holdStatusCheck() {
      let finishCheck!: () => void;
      get.mockImplementationOnce(() => new Promise(resolve => {
        finishCheck = () => {
          current = { ...binding, id: "other-tab", pairingExpiresAt: new Date(Date.now() + 900_000).toISOString() };
          resolve({ ...connection, binding: { ...current, pairingOperatorId: "user-1" } });
        };
      }));
      flushSync(() => button("Check status")!.click());
      return () => finishCheck();
    }
    return { get, post, holdStatusCheck };
  }

  it("limits pending Duet replacement to the original editor across an account change, reload and expiry", async () => {
    const { get, post } = mockDuetPairing(10_000);
    const revoke = vi.spyOn(api, "delete").mockRejectedValue(Error("Unexpected revoke"));
    const renderSettings = (client: QueryClient) => flushSync(() => root!.render(<QueryClientProvider client={client}>
      <DuetRunnerConnection companyId="company-1" agentId="leo" />
    </QueryClientProvider>));
    const newClient = () => createAppQueryClient({ connectivity: createConnectivityStore({ browserOnline: true }) });
    const client = newClient();
    root = createRoot(host);
    renderSettings(client);
    await vi.waitFor(() => expect(button("Reconnect Claude Duet")?.disabled).toBe(false));
    vi.useFakeTimers();
    flushSync(() => button("Reconnect Claude Duet")!.click());
    await vi.waitFor(() => expect(button("Copy pairing code")).toBeDefined());
    mocks.userId = "user-2";
    get.mockResolvedValueOnce({ ...connection, binding: { ...binding, pairingOperatorId: "user-1",
      pairingExpiresAt: new Date(Date.now() + 10_000).toISOString() } });
    renderSettings(client);
    expect(document.querySelector('input[type="password"]')).toBeNull();
    await vi.waitFor(() => expect(button("Revoke access")).toBeDefined());
    expect(button("Create new code")).toBeUndefined();
    expect(button("Copy pairing code")).toBeUndefined();
    expect(host.textContent).toContain("person who started setup");
    expect(button("Check status")?.disabled).toBe(false);
    flushSync(() => root!.unmount());
    root = createRoot(host);
    const fresh = newClient();
    renderSettings(fresh);
    await vi.waitFor(() => expect(host.textContent).toContain("person who started setup"));
    expect(button("Create new code")).toBeUndefined();
    await advancePairingClock(10_000);
    await vi.waitFor(() => expect(host.textContent).toContain("expired"));
    expect(button("Create new code")).toBeUndefined();
    flushSync(() => button("Revoke access")!.click());
    expect(button("Confirm revoke")).toBeDefined();
    expect(revoke).not.toHaveBeenCalled();
    mocks.userId = "user-1";
    renderSettings(fresh);
    await vi.waitFor(() => expect(button("Create new code")?.disabled).toBe(false));
    expect(host.textContent).toContain("expired");
    expect(button("Confirm revoke")).toBeUndefined();
    expect(button("Copy pairing code")).toBeUndefined();
    get.mockResolvedValueOnce({ ...connection, binding: { ...binding, status: "connected", connected: true } });
    flushSync(() => button("Check status")!.click());
    await vi.waitFor(() => expect(button("Copy verification prompt")).toBeDefined());
    expect(button("Create new code")).toBeUndefined();
    expect(host.textContent).not.toContain("expired");
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("removes the local Duet code and cancels renewal when another tab completes consent", async () => {
    const { get, post } = mockDuetPairing(10_000);
    await openDuet();
    await vi.waitFor(() => expect(button("Continue")?.disabled).toBe(false));
    vi.useFakeTimers();
    flushSync(() => button("Continue")!.click());
    await vi.waitFor(() => expect(button("Copy pairing code")).toBeDefined());
    get.mockResolvedValue({ ...connection, binding: { ...binding, status: "connected", connected: true } });
    await advancePairingClock(2_500);
    await vi.waitFor(() => expect(button("Copy verification prompt")).toBeDefined());
    expect(button("Copy pairing code")).toBeUndefined();
    expect(document.querySelector('input[type="password"]')).toBeNull();
    await advancePairingClock(10_000);
    expect(button("Create new code")).toBeUndefined();
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("keeps a pending Duet code across remount and replaces only the latest binding on request", async () => {
    const { post, holdStatusCheck } = mockDuetPairing();
    await openDuet();
    await vi.waitFor(() => expect(button("Continue")?.disabled).toBe(false));
    flushSync(() => button("Continue")!.click());
    await vi.waitFor(() => expect(button("Copy pairing code")).toBeDefined());
    expect(post).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenLastCalledWith(bindingApi, { replaceBindingId: undefined });
    flushSync(() => root!.unmount());

    const client = await openDuet();
    await vi.waitFor(() => expect(button("Check status")?.disabled).toBe(false));
    expect(post).toHaveBeenCalledTimes(2);
    expect(button("Create new code")?.disabled).toBe(false);
    expect(document.querySelector('input[type="password"]')).toBeNull();
    const finishCheck = holdStatusCheck();
    await vi.waitFor(() => expect(button("Create new code")?.disabled).toBe(true));
    finishCheck();
    await vi.waitFor(() => expect(button("Create new code")?.disabled).toBe(false));
    expect(post).toHaveBeenCalledTimes(2);
    flushSync(() => button("Create new code")!.click());
    await vi.waitFor(() => expect(button("Copy pairing code")).toBeDefined());
    expect(post).toHaveBeenCalledTimes(3);
    expect(post).toHaveBeenLastCalledWith(bindingApi, { replaceBindingId: "other-tab" });
    const code = "replacement".repeat(4);
    expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe(code);
    expect(JSON.stringify(client.getQueryCache().getAll().map(q => q.state.data))).not.toContain(code);
    expect(JSON.stringify(client.getMutationCache().getAll().map(m => m.state))).not.toContain(code);
  });

  it("renews an expired local Duet code but leaves another tab's binding alone during a refresh", async () => {
    const { post, holdStatusCheck } = mockDuetPairing(1_000);
    await openDuet();
    await vi.waitFor(() => expect(button("Continue")?.disabled).toBe(false));
    vi.useFakeTimers();
    flushSync(() => button("Continue")!.click());
    await vi.waitFor(() => expect(button("Copy pairing code")).toBeDefined());
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("replacement".repeat(4)));
    expect(post).toHaveBeenLastCalledWith(bindingApi, { replaceBindingId: "first" });
    await vi.waitFor(() => expect(button("Check status")?.disabled).toBe(false));
    const finishCheck = holdStatusCheck();
    await vi.waitFor(() => expect(button("Check status")?.disabled).toBe(true));
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(button("Copy pairing code")).toBeUndefined());
    expect(document.querySelector('input[type="password"]')).toBeNull();
    finishCheck();
    await vi.waitFor(() => expect(button("Create new code")?.disabled).toBe(false));
    expect(button("Copy pairing code")).toBeUndefined();
    expect(post).toHaveBeenCalledTimes(3);
  });

  it.each([["dialog", "before"], ["dialog", "during"], ["settings", "before"], ["settings", "during"]])(
    "keeps the Duet code in %s when the tab rechecks the same account %s pairing finishes", async (surface, timing) => {
    const { get, post } = mockDuetPairing();
    mocks.getExperimental.mockResolvedValue(duetSettings);
    const client = createAppQueryClient({ connectivity: createConnectivityStore({ browserOnline: true }) });
    client.setQueryData(queryKeys.health, { status: "ok", hiddenSettings: [] });
    root = createRoot(host);
    const render = () => flushSync(() => root!.render(<QueryClientProvider client={client}>
      {surface === "settings" ? <DuetRunnerConnection companyId="company-1" agentId="leo" />
        : <ExternalAgentInviteDialog companyId="company-1" initialPreset="claude_duet" initialDuetName={agent.name} onClose={vi.fn()} onBack={vi.fn()} />}
    </QueryClientProvider>));
    const password = () => document.querySelector<HTMLInputElement>('input[type="password"]');
    const pairings = () => post.mock.calls.filter(([path]) => path === bindingApi).length;
    let finishPairing = () => {};
    const pair = post.getMockImplementation()!;
    if (timing === "during") post.mockImplementation(async (path, body) => {
      if (path === bindingApi) await new Promise<void>(resolve => { finishPairing = resolve; });
      return pair(path, body);
    });
    render();
    const start = surface === "settings" ? "Reconnect Claude Duet" : "Continue";
    await vi.waitFor(() => expect(button(start)?.disabled).toBe(false));
    flushSync(() => button(start)!.click());
    if (timing === "before") await vi.waitFor(() => expect(password()?.value).toBe("first".repeat(4)));
    else await vi.waitFor(() => expect(pairings()).toBe(1));

    mocks.current = false;
    render();
    expect(document.body.textContent).toContain("Checking your account");
    expect(password()).toBeNull();
    const reads = get.mock.calls.length;
    finishPairing();
    await flushReact();
    expect(password()).toBeNull();
    expect(get.mock.calls.length).toBe(reads);

    mocks.current = true;
    render();
    await vi.waitFor(() => expect(password()?.value).toBe("first".repeat(4)));
    await vi.waitFor(() => expect(button("Check status")?.disabled ?? false).toBe(false));
    expect(password()?.value).toBe("first".repeat(4));
    expect(pairings()).toBe(1);
  });

  it("stops automatic Duet renewal if a new code already looks expired", async () => {
    const { post } = mockDuetPairing(-1_000);
    await openDuet();
    await vi.waitFor(() => expect(button("Continue")?.disabled).toBe(false));
    vi.useFakeTimers();
    flushSync(() => button("Continue")!.click());
    await vi.waitFor(() => expect(button("Create new code")?.disabled).toBe(false));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(post).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("clock");
    expect(button("Copy pairing code")).toBeUndefined();
  });

  it("does not reconnect a verified Duet when a status check observes revocation", async () => {
    const verified = { ...binding, status: "ready", connected: true };
    let current: typeof verified | null = verified;
    vi.spyOn(api, "get").mockImplementation(async path => {
      if (path === duetApi) return { agent, approvalId: null, binding: current };
      if (path !== bindingApi) throw Error("Unexpected read");
      return { ...connection, agentLifecycleState: "ready", binding: current };
    });
    const post = vi.spyOn(api, "post").mockRejectedValue(Error("Unexpected write"));
    const client = await openDuet();
    await vi.waitFor(() => expect(button("Done")?.disabled).toBe(false));
    expect(button("Create new code")).toBeUndefined();
    current = null;
    await client.invalidateQueries({ queryKey: ["duet-binding"] });
    await vi.waitFor(() => expect(button("Reconnect Claude Duet")?.disabled).toBe(false));
    expect(button("Done")).toBeUndefined();
    flushSync(() => root!.unmount());
    await openDuet();
    await vi.waitFor(() => expect(button("Reconnect Claude Duet")?.disabled).toBe(false));
    expect(post).not.toHaveBeenCalled();
  });

  it("does not request a Duet code for an operator without configuration permission", async () => {
    vi.spyOn(api, "get").mockImplementation(async path => {
      if (path === duetApi) return { agent, approvalId: null, binding };
      if (path !== bindingApi) throw Error("Unexpected read");
      return { ...connection, canManageBinding: false, binding };
    });
    const post = vi.spyOn(api, "post").mockRejectedValue(Error("Unexpected write"));
    await renderDialog({ experimental: duetSettings, initialPreset: "claude_duet", hiddenSettings: [] });
    await vi.waitFor(() => expect(document.body.textContent).toContain("permission to configure this agent"));
    expect(button("Copy pairing code")).toBeUndefined();
    expect(post).not.toHaveBeenCalled();
  });

  it("resumes a pending Duet hire and never rotates an authorized connection", async () => {
    let blocked = true;
    vi.spyOn(api, "get").mockImplementation(async path => {
      if (path === duetApi) return { agent, approvalId: "approval-1", binding };
      if (path !== bindingApi) throw Error("Unexpected read");
      return { ...connection, canConfigureConnection: !blocked, agentStatus: blocked ? "pending_approval" : "idle",
        binding: blocked ? null : { ...binding, connected: true, status: "connected" } };
    });
    const post = vi.spyOn(api, "post").mockRejectedValue(Error("Unexpected write"));
    const client = await renderDialog({ experimental: duetSettings, initialPreset: "claude_duet", hiddenSettings: [] });
    await vi.waitFor(() => expect(document.querySelector('a[href="/approvals/approval-1"]')).not.toBeNull());
    blocked = false;
    await client.invalidateQueries();
    await vi.waitFor(() => expect(button("Copy verification prompt")).toBeDefined());
    expect(document.querySelector('a[href="/approvals/approval-1"]')).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    ["terminating", "Paperclip is terminating this agent"],
    ["cleaning_up", "Paperclip is cleaning up this agent"],
  ])("shows Duet lifecycle guidance during %s and keeps revocation available", async (agentLifecycleState, message) => {
    vi.spyOn(api, "get").mockImplementation(async path => {
      if (path !== bindingApi) throw Error("Unexpected read");
      return { ...connection, agentLifecycleState, agentStatus: "terminated", canConfigureConnection: false,
        binding: { ...binding, status: "ready", connected: true } };
    });
    const post = vi.spyOn(api, "post").mockRejectedValue(Error("Unexpected write"));
    const client = new QueryClient();
    root = createRoot(host);
    flushSync(() => root!.render(<QueryClientProvider client={client}>
      <DuetRunnerConnection companyId="company-1" agentId="leo" />
    </QueryClientProvider>));
    await vi.waitFor(() => expect(button("Revoke access")?.disabled).toBe(false));
    expect(host.textContent).toContain(message);
    expect(host.textContent).not.toContain("Resume this agent");
    expect(button("Reconnect Claude Duet")).toBeUndefined();
    expect(post).not.toHaveBeenCalled();
  });

  it("lets a Duet operator recheck resumption in Runtime without reloading", async () => {
    const status = vi.spyOn(api, "get").mockResolvedValue({ ...connection, binding: null,
      agentStatus: "paused", agentLifecycleState: "resuming", canConfigureConnection: false });
    const post = vi.spyOn(api, "post").mockRejectedValue(Error("Unexpected write"));
    const client = new QueryClient();
    root = createRoot(host);
    flushSync(() => root!.render(<QueryClientProvider client={client}>
      <DuetRunnerConnection companyId="company-1" agentId="leo" />
    </QueryClientProvider>));
    await vi.waitFor(() => expect(host.textContent).toContain("Paperclip is resuming this agent"));
    expect(button("Reconnect Claude Duet")).toBeUndefined();
    expect(button("Check status")?.disabled).toBe(false);
    status.mockResolvedValue({ ...connection, binding: null, agentStatus: "paused" });
    flushSync(() => button("Check status")!.click());
    await vi.waitFor(() => expect(button("Reconnect Claude Duet")?.disabled).toBe(false));
    expect(host.textContent).not.toContain("Paperclip is resuming this agent");
    expect(post).not.toHaveBeenCalled();
  });

  it("requires explicit revocation in Runtime settings and reconnects the same agent", async () => {
    let status: "ready" | "pairing" | null = "ready";
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    vi.spyOn(api, "get").mockImplementation(async path => {
      if (path !== bindingApi) throw Error("Unexpected read");
      return { ...connection, agentLifecycleState: "ready",
        binding: status && { ...binding, connected: status === "ready", id: status === "ready" ? "first" : "next", status,
          pairingOperatorId: status === "pairing" ? "user-1" : undefined, pairingExpiresAt: expiresAt } };
    });
    const revoke = vi.spyOn(api, "delete").mockImplementation(async () => {
      status = null;
      return { ok: true };
    });
    const pair = vi.spyOn(api, "post").mockImplementation(async () => {
      status = "pairing";
      return { bindingId: "next", pairingCode: "n".repeat(32), expiresAt };
    });
    const client = new QueryClient();
    root = createRoot(host);
    flushSync(() => root!.render(<QueryClientProvider client={client}>
      <DuetRunnerConnection companyId="company-1" agentId="leo" />
    </QueryClientProvider>));
    await vi.waitFor(() => expect(button("Revoke access")).toBeDefined());
    expect(button("Reconnect Claude Duet")).toBeUndefined();
    flushSync(() => button("Revoke access")!.click());
    expect(revoke).not.toHaveBeenCalled();
    flushSync(() => button("Confirm revoke")!.click());
    await vi.waitFor(() => expect(button("Reconnect Claude Duet")).toBeDefined());
    expect(revoke).toHaveBeenCalledWith(bindingApi, { bindingId: "first" });
    expect(pair).not.toHaveBeenCalled();
    flushSync(() => button("Reconnect Claude Duet")!.click());
    await vi.waitFor(() => expect(button("Copy pairing code")).toBeDefined());
    expect(pair).toHaveBeenCalledWith(bindingApi, { replaceBindingId: undefined });
    expect(pair).toHaveBeenCalledTimes(1);
  });

  it("shows operator-managed copy for OpenAI Dot when instance.experimental.enableOpenAiDot is hidden", async () => {
    await renderDialog({
      experimental: {
        enableOpenAiDot: false,
        enableGrokBot: true,
        enableNativeRunner: true,
      },
      hiddenSettings: ["instance.experimental.enableOpenAiDot"],
    });

    const text = document.body.textContent ?? "";
    expect(text).toContain("OpenAI Dot is managed by your hosting operator. Contact support to request access.");
    expect(text).not.toContain("Enable OpenAI Dot in experimental settings");

    const dotButton = Array.from(document.body.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Dot"),
    );
    expect(dotButton?.disabled).toBe(true);
    expect(dotButton?.getAttribute("title")).toBe(
      "OpenAI Dot is managed by your hosting operator. Contact support to request access.",
    );
  });

  it("shows operator-managed copy for both Dot and Grok Bot when the experimental page is hidden", async () => {
    await renderDialog({
      experimental: {
        enableOpenAiDot: false,
        enableGrokBot: false,
        enableNativeRunner: false,
      },
      hiddenSettings: ["instance.experimental"],
    });

    const text = document.body.textContent ?? "";
    expect(text).toContain("OpenAI Dot is managed by your hosting operator. Contact support to request access.");
    expect(text).toContain("Grok Bot is managed by your hosting operator. Contact support to request access.");
    expect(text).not.toMatch(/experimental settings/i);
  });

  it("keeps self-hosted experimental settings guidance when enableOpenAiDot is not hidden", async () => {
    await renderDialog({
      experimental: {
        enableOpenAiDot: false,
        enableGrokBot: false,
        enableNativeRunner: true,
      },
      hiddenSettings: [],
    });

    const text = document.body.textContent ?? "";
    expect(text).toContain("Enable OpenAI Dot in experimental settings.");
    expect(text).toContain("Enable Grok Bot in Settings → General.");
  });

  it("directs users to the operator when Grok Bot is centrally disabled", async () => {
    await renderDialog({
      experimental: { enableGrokBot: false, enableNativeRunner: true, managedKeys: { enableGrokBot: { managed: true } } },
      hiddenSettings: [],
    });
    expect(document.body.textContent).toContain("Grok Bot is managed by your hosting operator.");
  });

  it("shows operator-managed copy for Muse when instance.experimental.enableMuse is hidden", async () => {
    await renderDialog({
      experimental: {
        enableOpenAiDot: true,
        enableGrokBot: true,
        enableMuse: false,
        enableNativeRunner: true,
      },
      hiddenSettings: ["instance.experimental.enableMuse"],
      initialPreset: "muse",
    });

    const text = document.body.textContent ?? "";
    expect(text).toContain("Muse is managed by your hosting operator. Contact support to request access.");
    expect(text).not.toContain("Enable Muse in experimental settings");
  });

  it("keeps self-hosted experimental settings guidance for Muse when toggles are not hidden", async () => {
    await renderDialog({
      experimental: {
        enableOpenAiDot: true,
        enableGrokBot: true,
        enableMuse: false,
        enableNativeRunner: true,
      },
      hiddenSettings: [],
      initialPreset: "muse",
    });

    const text = document.body.textContent ?? "";
    expect(text).toContain("Enable Muse in experimental settings to connect your personal Muse.");
  });

  it("distinguishes successful Muse connection checks from acceptance of an assignment", () => {
    root = createRoot(host);
    flushSync(() => root!.render(<MuseConnectionChecks state={{
      paired: true, receiverDetected: true, backgroundReplyVerified: true, ready: true,
    }} />));
    expect(host.querySelector('[role="status"]')?.textContent).toBe(
      "Muse is connected. Check each task to see whether Muse has accepted it.",
    );
    expect(host.textContent).not.toContain("confirms Muse can work");
  });

  it("names the resumed Muse agent and company while showing disconnected checks", async () => {
    const client = new QueryClient();
    root = createRoot(host);
    flushSync(() => root!.render(<QueryClientProvider client={client}><Dialog open onOpenChange={vi.fn()}>
      <ExternalAgentInviteContent preset="muse" prompt="fresh prompt" companyName="Acme"
        museAgentName="Maia" museConnection={{ paired: true, receiverDetected: true,
          backgroundReplyVerified: true, ready: false, problem: "disconnected" }}
        connection={{ phase: "waiting" }} onSelect={vi.fn()} onBack={vi.fn()} onClose={vi.fn()}
        onCopied={vi.fn()} onRetry={vi.fn()} onNewPrompt={vi.fn()} />
    </Dialog>
    </QueryClientProvider>));

    expect(document.body.textContent).toContain("Reconnect Maia in Acme to your personal Muse. This keeps the same Paperclip agent.");
    expect(Array.from(document.body.querySelectorAll("button")).some(button => button.textContent === "Reconnect Muse")).toBe(true);
  });

  it("links an authorized Muse invitation to its own runtime without reusing the spent prompt", () => {
    root = createRoot(host);
    const replace = vi.fn();
    flushSync(() => root!.render(<Dialog open onOpenChange={vi.fn()}>
      <ExternalAgentInviteContent preset="muse" prompt="" companyName="Acme" museAgentId="maia"
        museConnection={{ paired: true, waitingFor: "client", receiverDetected: false, backgroundReplyVerified: false, ready: false }}
        connection={{ phase: "waiting" }} onSelect={vi.fn()} onBack={vi.fn()} onClose={vi.fn()}
        onCopied={vi.fn()} onRetry={vi.fn()} onNewPrompt={replace} />
    </Dialog>));
    expect(document.querySelector('a[href="/agents/maia/runtime"]')?.textContent).toBe("Runtime settings");
    expect(document.body.textContent).not.toContain("Paste the setup prompt");
    expect(document.body.textContent).not.toContain("Muse is connected");
    expect(replace).not.toHaveBeenCalled();
  });

  it.each(["pending", "expired"])("recovers after consent with a %s Muse code without automatic repair", async credentialState => {
    const agent = { id: "maia", name: "Maia", status: "idle" };
    const binding = { id: "spent", generation: 1, revision: 2, status: "connected", paired: true, credentialState,
      receiverDetected: false, backgroundReplyVerified: false };
    mocks.resumeMuse.mockResolvedValue({ agent, binding });
    mocks.getMuseConnection.mockResolvedValue({ enabled: true, publicOrigin: "https://paperclip.example",
      canConfigureConnection: true, agentLifecycleState: "verifying", agentStatus: "idle", binding });
    await renderDialog({ experimental: { enableMuse: true }, initialPreset: "muse" });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Reconnect Muse"));
    expect(document.body.textContent).toContain("v10");
    expect(document.body.textContent).not.toContain("Copy v11 prompt");
    expect(mocks.pairMuse).not.toHaveBeenCalled();
    const reconnect = Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Reconnect Muse");
    if (credentialState === "pending") {
      expect(reconnect).toBeUndefined();
      return;
    }
    mocks.pairMuse.mockRejectedValueOnce(new Error("No automatic retry"));
    act(() => reconnect!.click());
    expect(mocks.pairMuse).not.toHaveBeenCalled();
    const replace = await vi.waitFor(() => {
      const button = Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Replace connection");
      expect(button).toBeDefined();
      return button!;
    });
    act(() => replace.click());
    await vi.waitFor(() => expect(mocks.pairMuse).toHaveBeenCalledExactlyOnceWith("company-1", "maia",
      { replaceBindingId: binding.id, expectedRevision: 2 }));
  });

  it.each([false, true])("handles a closing Muse invitation with retained Stop=%s", async stop => {
    const binding = { id: "binding", generation: 1, revision: 2, status: "ready", paired: true, credentialState: "active",
      receiverDetected: true, backgroundReplyVerified: true,
      stop: { status: stop ? "worker_reported" : "none", nativeEffectsUnknown: false } };
    mocks.resumeMuse.mockResolvedValue({ agent: { id: "maia", name: "Maia", status: "idle" }, binding });
    mocks.getMuseConnection.mockResolvedValue({ enabled: true, publicOrigin: "https://paperclip.example",
      canConfigureConnection: false, agentLifecycleState: "cleaning_up", agentStatus: "terminated", binding });
    await renderDialog({ experimental: { enableMuse: true }, initialPreset: "muse" });
    if (stop) {
      await vi.waitFor(() => expect(document.querySelector('a[href="/agents/maia/runtime"]')?.textContent).toBe("Review in Runtime settings"));
      expect(document.body.textContent).toContain("Verify that the earlier Muse worker stopped");
    } else {
      await vi.waitFor(() => expect(document.body.textContent).toContain("Paperclip is cleaning up this agent"));
      const reads = mocks.getMuseConnection.mock.calls.length;
      button("Check status")!.click();
      await vi.waitFor(() => expect(mocks.getMuseConnection.mock.calls.length).toBeGreaterThan(reads));
    }
    expect(document.body.textContent).toContain("Background reply verified");
    expect(document.body.textContent).not.toContain("Resolve this agent’s setup or approval blocker");
    expect(button("Reconnect Muse")).toBeUndefined();
    expect(document.querySelector('button[aria-label="Copy setup prompt"]')).toBeNull();
    expect(mocks.pairMuse).not.toHaveBeenCalled();
    expect(mocks.verifyMuse).not.toHaveBeenCalled();
  });

  it("starts first-time setup once after the Muse operator account is current", async () => {
    mocks.current = false;
    const agent = { id: "maia", name: "Maia", status: "idle" };
    mocks.resumeMuse.mockResolvedValue({ agent, binding: null });
    mocks.getMuseConnection.mockResolvedValue({ enabled: true, publicOrigin: "https://paperclip.example",
      canConfigureConnection: true, agentLifecycleState: "preparing", agentStatus: "idle", binding: null });
    mocks.pairMuse.mockRejectedValueOnce(new Error("No automatic retry"));
    const client = await renderDialog({ experimental: { enableMuse: true }, initialPreset: "muse" });
    await vi.waitFor(() => expect(mocks.getMuseConnection).toHaveBeenCalled());
    await flushReact();
    expect(mocks.pairMuse).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    mocks.current = true;
    await client.invalidateQueries({ queryKey: ["muse-binding"] });
    await vi.waitFor(() => expect(mocks.pairMuse).toHaveBeenCalledExactlyOnceWith("company-1", "maia", {}));
  });

  it("waits for an explicit choice on a configured fresh Muse agent and keeps v10 as the default", async () => {
    const agent = { id: "maia", name: "Maia", status: "idle" };
    const connection = { enabled: true, publicOrigin: "https://paperclip.example",
      canConfigureConnection: true, agentLifecycleState: "preparing", agentStatus: "idle" };
    const binding = { id: "standard", generation: 1, revision: 2, status: "pairing", paired: false, credentialState: "pending" };
    mocks.resumeMuse.mockResolvedValue({ agent, binding: null });
    mocks.getMuseConnection.mockImplementation(async () => mocks.pairMuse.mock.calls.length
      ? { ...connection, binding }
      : { ...connection, binding: null, freshSetup: { review: null, pending: false } });
    mocks.pairMuse.mockResolvedValue({ bindingId: binding.id, generation: 1, revision: 2, assetVersion: 10,
      setupInstruction: "standard setup", expiresAt: new Date(Date.now() + 600_000).toISOString() });
    await renderDialog({ experimental: { enableMuse: true }, initialPreset: "muse" });
    const standard = () => Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Use v10");
    await vi.waitFor(() => expect(standard()).toBeDefined());
    expect(document.body.textContent).toContain("identify");
    expect(document.body.textContent).not.toContain("Copy v11 prompt");
    expect(mocks.pairMuse).not.toHaveBeenCalled();
    act(() => standard()!.click());
    await vi.waitFor(() => expect(document.querySelector('button[aria-label="Copy setup prompt"]')).not.toBeNull());
    expect(mocks.pairMuse).toHaveBeenCalledExactlyOnceWith("company-1", "maia", {});
    expect(standard()).toBeUndefined();
  });

  const museButton = (label: string) => Array.from(document.querySelectorAll("button")).find(button => button.textContent === label);

  async function renderFreshMuseReview() {
    const agent = { id: "maia", name: "Maia", status: "idle" };
    const connection = { enabled: true, publicOrigin: "https://paperclip.example", binding: null,
      canConfigureConnection: true, agentLifecycleState: "preparing", agentStatus: agent.status };
    const review = { id: "proof", companyId: "company-1", companyName: "Acme", operatorId: "user-1",
      agentId: agent.id, agentName: agent.name, origin: connection.publicOrigin, commit: "a".repeat(40),
      expiresAt: new Date(Date.now() + 60_000).toISOString(), pendingBindingId: null, pendingRevision: null };
    mocks.resumeMuse.mockResolvedValue({ agent, binding: null });
    mocks.getMuseConnection.mockResolvedValue({ ...connection, freshSetup: { review, pending: false } });
    const client = await renderDialog({ experimental: { enableMuse: true }, initialPreset: "muse" });
    await vi.waitFor(() => expect(museButton("Review v11 access")?.disabled).toBe(false));
    act(() => museButton("Review v11 access")!.click());
    expect(museButton("Copy v11 prompt")?.disabled).toBe(false);
    const refetchBinding = () => client.invalidateQueries({ queryKey: ["muse-binding", "company-1", "user-1", agent.id] });
    return { agent, connection, review, refetchBinding };
  }

  it("keeps v10 an explicit, usable choice when the fresh Muse trial disappears before pairing", async () => {
    const { connection, review, refetchBinding } = await renderFreshMuseReview();
    mocks.getMuseConnection.mockResolvedValue(connection);
    await refetchBinding();
    await vi.waitFor(() => expect(museButton("Copy v11 prompt")).toBeUndefined());
    expect(museButton("Review v11 access")).toBeUndefined();
    expect(museButton("Use v10")?.disabled).toBe(false);
    expect(mocks.pairMuse).not.toHaveBeenCalled();

    const binding = { id: "standard", generation: 1, revision: 1, status: "pairing", paired: false, credentialState: "pending" };
    mocks.getMuseConnection.mockResolvedValue({ ...connection, binding });
    mocks.pairMuse.mockResolvedValueOnce({ bindingId: binding.id, generation: 1, revision: 1, assetVersion: 10,
      setupInstruction: "standard setup", expiresAt: review.expiresAt });
    act(() => museButton("Use v10")!.click());
    await vi.waitFor(() => expect(document.querySelector('button[aria-label="Copy setup prompt"]')).not.toBeNull());
    expect(mocks.pairMuse).toHaveBeenCalledExactlyOnceWith("company-1", "maia", {});
  });

  it("explains changed Muse eligibility before asking the owner for another release check", async () => {
    const { connection, refetchBinding } = await renderFreshMuseReview();
    mocks.getMuseConnection.mockResolvedValue({ ...connection, freshSetup: { review: null, pending: false, unavailable: true } });
    await refetchBinding();
    await vi.waitFor(() => expect(document.body.textContent).toContain("no previous work or connection"));
    const message = document.querySelector('[role="status"]')?.textContent;
    expect(message).toMatch(/no previous work or connection.*After.*identify.*without a client version.*refresh/i);
    expect(museButton("Refresh setup")).toBeDefined();
    expect(museButton("Copy v11 prompt")).toBeUndefined();
    expect(mocks.pairMuse).not.toHaveBeenCalled();
  });

  it("requires a fresh invitation and review after identify reports a renamed Muse agent", async () => {
    const { agent, connection, review, refetchBinding } = await renderFreshMuseReview();
    const renamed = { ...agent, name: "Vega" };
    const updated = { ...review, id: "new-proof", agentName: renamed.name };
    mocks.getMuseConnection.mockResolvedValue({ ...connection, freshSetup: { review: updated, pending: false } });
    await refetchBinding();
    await vi.waitFor(() => expect(museButton("Refresh setup")?.disabled).toBe(false));
    expect(museButton("Copy v11 prompt")).toBeUndefined();
    expect(museButton("Review v11 access")).toBeUndefined();

    mocks.resumeMuse.mockClear().mockResolvedValue({ agent: renamed, binding: null });
    act(() => museButton("Refresh setup")!.click());
    await vi.waitFor(() => expect(museButton("Review v11 access")?.disabled).toBe(false));
    expect(mocks.resumeMuse).toHaveBeenCalledWith("company-1", expect.any(AbortSignal));
    expect(museButton("Copy v11 prompt")).toBeUndefined();
    act(() => museButton("Review v11 access")!.click());
    expect(document.body.textContent).toContain(renamed.name);
    expect(museButton("Copy v11 prompt")?.disabled).toBe(false);
    expect(mocks.pairMuse).not.toHaveBeenCalled();
  });

  it("never renews an unused v11 prompt on resume and warns before explicitly switching to v10", async () => {
    const agent = { id: "maia", name: "Maia", status: "idle" };
    const binding = { id: "unused", generation: 1, revision: 2, status: "pairing", paired: false, credentialState: "expired" };
    mocks.resumeMuse.mockResolvedValue({ agent, binding });
    mocks.getMuseConnection.mockResolvedValue({ enabled: true, publicOrigin: "https://paperclip.example",
      canConfigureConnection: true, agentLifecycleState: "preparing", agentStatus: "idle", binding,
      freshSetup: { pending: true, review: null } });
    mocks.pairMuse.mockRejectedValueOnce(new Error("Invitation changed"));
    await renderDialog({ experimental: { enableMuse: true }, initialPreset: "muse" });
    await vi.waitFor(() => expect(document.body.textContent).toContain("invalidates the previous unused prompt"));
    expect(mocks.pairMuse).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("Create a new prompt");
    const standard = Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Use v10");
    await act(async () => { standard!.click(); });
    expect(mocks.pairMuse).toHaveBeenCalledExactlyOnceWith("company-1", "maia", { replaceBindingId: "unused", expectedRevision: 2 });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Invitation changed"));
  });

  it("keeps the pending Muse prompt usable across a remount until the operator replaces it", async () => {
    const agent = { id: "maia", name: "Maia", status: "idle" };
    const connection = { enabled: true, publicOrigin: "https://paperclip.example",
      canConfigureConnection: true, agentLifecycleState: "preparing", agentStatus: "idle" };
    const binding = { id: "initial", generation: 1, revision: 2, status: "pairing", paired: false, credentialState: "pending" };
    const options = { experimental: { enableMuse: true }, initialPreset: "muse" } as const;
    const copy = () => document.querySelector('button[aria-label="Copy setup prompt"]');
    const replace = () => Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Create a new prompt");
    const pairing = (id: string, generation: number) => ({ bindingId: id, generation, revision: 2,
      setupInstruction: "setup-" + id, expiresAt: new Date(Date.now() + 600_000).toISOString() });
    mocks.resumeMuse.mockResolvedValue({ agent, binding: null });
    mocks.getMuseConnection.mockResolvedValueOnce({ ...connection, binding: null }).mockResolvedValue({ ...connection, binding });
    mocks.pairMuse.mockResolvedValueOnce(pairing("initial", 1)).mockResolvedValueOnce(pairing("replacement", 2));
    await renderDialog(options);
    await vi.waitFor(() => expect(copy()).not.toBeNull());
    const scope = Array.from(document.querySelectorAll("p")).find(p => p.textContent?.includes("Always allow"));
    expect(scope?.textContent).toMatch(/may cover a parent domain and all its subdomains/);
    expect(scope?.textContent).toMatch(/accept tasks assigned to this agent in this company without asking again/);
    expect(scope?.textContent).toContain("Muse tool permissions and Paperclip approvals still apply");
    expect(scope?.compareDocumentPosition(copy()!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(mocks.pairMuse).toHaveBeenCalledExactlyOnceWith("company-1", "maia", {});
    flushSync(() => root!.unmount());

    mocks.resumeMuse.mockResolvedValue({ agent, binding });
    const client = await renderDialog(options);
    await vi.waitFor(() => expect(replace()).toBeDefined());
    expect(mocks.pairMuse).toHaveBeenCalledTimes(1);
    expect(copy()).toBeNull();
    expect(document.body.textContent).not.toContain("Always allow");
    expect(document.body.textContent).toContain("another tab");
    const next = { ...binding, id: "replacement", generation: 2 };
    mocks.getMuseConnection.mockResolvedValue({ ...connection, binding: next });
    replace()!.click();
    await vi.waitFor(() => expect(copy()).not.toBeNull());
    expect(mocks.pairMuse).toHaveBeenLastCalledWith("company-1", "maia", { replaceBindingId: "initial", expectedRevision: 2 });

    mocks.getMuseConnection.mockResolvedValue({ ...connection, binding: { ...next, id: "other-tab", generation: 3 } });
    await client.invalidateQueries({ queryKey: ["muse-binding", "company-1", "user-1", "maia"] });
    await vi.waitFor(() => expect(replace()).toBeDefined());
    expect(copy()).toBeNull();
    expect(mocks.pairMuse).toHaveBeenCalledTimes(2);
  });

  it.each(["approval", "expiry"])("prepares one Muse prompt after %s", async (reason) => {
    const approval = reason === "approval";
    const old = { id: "expired", generation: 1, revision: 2, status: "pairing", paired: false, credentialState: "expired" };
    const agent = { id: "maia", name: "Maia", status: approval ? "pending_approval" : "idle" };
    const connection = { enabled: true, publicOrigin: "https://paperclip.example", agentLifecycleState: "preparing" };
    const eligible = { ...connection, agentStatus: "idle", canConfigureConnection: true };
    mocks.resumeMuse.mockResolvedValue({ agent, approvalId: approval ? "approval" : null, binding: approval ? null : old });
    if (approval) mocks.getMuseConnection.mockResolvedValueOnce({ ...connection,
      agentStatus: "pending_approval", canConfigureConnection: false, binding: null });
    mocks.getMuseConnection.mockResolvedValueOnce({ ...eligible, binding: approval ? null : old })
      .mockResolvedValue({ ...eligible, binding: { ...old, id: "fresh", generation: 2, credentialState: "pending" } });
    mocks.pairMuse.mockResolvedValueOnce({ bindingId: "fresh", generation: 2, revision: 2,
      setupInstruction: "setup-fresh", expiresAt: new Date(Date.now() + 600_000).toISOString() });
    const client = await renderDialog({ experimental: { enableMuse: true }, initialPreset: "muse" });
    if (approval) {
      await vi.waitFor(() => expect(document.body.textContent).toContain("Review approval"));
      expect(mocks.pairMuse).not.toHaveBeenCalled();
      await client.invalidateQueries({ queryKey: ["muse-binding", "company-1", "user-1", "maia"] });
    }
    await vi.waitFor(() => expect(document.querySelector('button[aria-label="Copy setup prompt"]')).not.toBeNull());
    expect(mocks.pairMuse).toHaveBeenCalledExactlyOnceWith("company-1", "maia",
      approval ? {} : { replaceBindingId: old.id, expectedRevision: old.revision });
  });

  it("refreshes a failed Muse pairing without replacing a prompt created in another tab", async () => {
    const connection = { enabled: true, publicOrigin: "https://paperclip.example",
      canConfigureConnection: true, agentLifecycleState: "preparing", agentStatus: "idle" };
    const binding = { id: "other-tab", generation: 1, revision: 2, status: "pairing", paired: false, credentialState: "pending" };
    mocks.resumeMuse.mockResolvedValue({ agent: { id: "maia", name: "Maia", status: "idle" }, binding: null });
    mocks.getMuseConnection.mockResolvedValueOnce({ ...connection, binding: null }).mockResolvedValue({ ...connection, binding });
    mocks.pairMuse.mockRejectedValueOnce(new Error("Invitation changed"));
    await renderDialog({ experimental: { enableMuse: true }, initialPreset: "muse" });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Create a new prompt"));
    expect(document.body.textContent).toContain("Invitation changed");
    Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Try again")!.click();
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("Invitation changed"));
    expect(document.body.textContent).toContain("Create a new prompt");
    expect(mocks.pairMuse).toHaveBeenCalledExactlyOnceWith("company-1", "maia", {});
  });

  it.each([
    ["revoked", "revoked", "worker_reported", false, "Verify that the earlier Muse worker stopped"],
    ["ready", "expired", "operator_attested", true, "check which changes were saved"],
    ["ready", "active", "cannot_confirm", false, "Verify that the earlier Muse worker stopped"],
    ["pairing", "pending", "worker_reported", false, "Verify that the earlier Muse worker stopped"],
    ["connected", "active", "operator_attested", true, "check which changes were saved"],
  ] as const)("routes a %s Muse invitation with %s credentials and a Stop hold to the existing agent", async (status, credentialState, stop, nativeEffectsUnknown, message) => {
    const binding = {
      id: "binding", generation: 1, revision: 2, status, paired: status !== "pairing",
      credentialState,
      receiverDetected: status !== "pairing", backgroundReplyVerified: status === "ready" || status === "revoked",
      stop: { status: stop, nativeEffectsUnknown },
    };
    mocks.resumeMuse.mockResolvedValue({ agent: { id: "maia", name: "Maia", status: "idle" }, binding });
    const connection = { enabled: true, publicOrigin: "https://paperclip.example",
      canConfigureConnection: true, agentLifecycleState: "ready", agentStatus: "idle", binding };
    mocks.getMuseConnection.mockResolvedValue(connection);
    const client = await renderDialog({ experimental: { enableMuse: true }, initialPreset: "muse" });
    await vi.waitFor(() => expect(document.body.textContent).toContain(message));
    expect(document.body.textContent).toContain("Reconnecting Maia in Acme won’t clear the earlier Stop");
    const checks = document.querySelector('[aria-label="Muse connection checks"]')!;
    if (credentialState === "revoked" || credentialState === "expired") {
      const reason = credentialState === "revoked" ? "Muse is disconnected." : "This Muse connection expired.";
      expect(checks.firstElementChild?.textContent).toBe(reason + " These checks show the last recorded setup results.");
      expect(checks.querySelectorAll("ol li")).toHaveLength(3);
      expect(checks.textContent).toContain("Background reply verified: complete");
    } else {
      expect(checks.textContent).not.toContain("last recorded setup results");
    }
    expect(document.querySelector('a[href="/agents/maia/runtime"]')?.textContent).toBe("Review in Runtime settings");
    expect(document.body.textContent).not.toContain("Muse can receive assignments");
    expect(document.body.textContent).not.toContain("Reconnect Muse");
    expect(document.querySelector('button[aria-label="Copy setup prompt"]')).toBeNull();
    expect(mocks.pairMuse).not.toHaveBeenCalled();
    expect(mocks.verifyMuse).not.toHaveBeenCalled();

    mocks.getMuseConnection.mockResolvedValue({ ...connection,
      binding: { ...binding, stop: { status: "none", nativeEffectsUnknown: false } } });
    await client.invalidateQueries({ queryKey: ["muse-binding", "company-1", "user-1", "maia"] });
    if (status === "pairing") {
      await vi.waitFor(() => expect(document.body.textContent).toContain("Create a new prompt"));
      expect(mocks.pairMuse).not.toHaveBeenCalled();
    } else if (status === "connected") {
      await vi.waitFor(() => expect(mocks.verifyMuse).toHaveBeenCalledExactlyOnceWith(
        "company-1", "maia", { bindingId: binding.id, generation: binding.generation, expectedRevision: binding.revision },
      ));
    } else {
      await vi.waitFor(() => expect(document.body.textContent).toContain(credentialState === "active" ? "Muse is connected" : "Reconnect Muse"));
      expect(document.body.textContent).not.toContain("last recorded setup results");
    }
    client.clear();
  });

  it("shows receiver recovery in an otherwise completed Muse invitation", () => {
    root = createRoot(host);
    flushSync(() => root!.render(<Dialog open onOpenChange={vi.fn()}>
      <ExternalAgentInviteContent preset="muse" prompt="" companyName="Acme"
        museConnection={{ paired: true, receiverDetected: true, backgroundReplyVerified: true, ready: true, receiverContactStale: true }}
        connection={{ phase: "waiting" }} onSelect={vi.fn()} onBack={vi.fn()} onClose={vi.fn()}
        onCopied={vi.fn()} onRetry={vi.fn()} onNewPrompt={vi.fn()} />
    </Dialog>));

    expect(document.body.textContent).toContain("Check your Muse connection");
    expect(document.body.textContent).not.toContain("Muse is connected");
    expect(document.body.textContent).not.toContain("Paste the setup prompt");
    expect(document.querySelector('a[href="https://muse.ai"]')?.textContent).toBe("Open Muse");
  });
});
