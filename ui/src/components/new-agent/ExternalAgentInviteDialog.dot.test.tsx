// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { copyTextToClipboard } from "@/lib/clipboard";
import { ExternalAgentInviteDialog } from "./ExternalAgentInviteDialog";

const mocks = vi.hoisted(() => ({
  accountIdentity: vi.fn(),
  createDotInvite: vi.fn(),
  resumeDotInvite: vi.fn(),
  getDotConnection: vi.fn(),
  pairDot: vi.fn(),
  retryDot: vi.fn(),
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompany: { id: "company-1", name: "Acme" } }),
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: { getExperimental: vi.fn(async () => ({ enableOpenAiDot: true })) },
}));

vi.mock("@/api/dotInvitations", () => ({
  dotInvitationsApi: {
    create: mocks.createDotInvite,
    resume: mocks.resumeDotInvite,
    connection: mocks.getDotConnection,
    pair: mocks.pairDot,
    retry: mocks.retryDot,
  },
}));

vi.mock("@/lib/clipboard", () => ({ copyTextToClipboard: vi.fn(async () => {}) }));

vi.mock("@/api/companies-query", async importOriginal => ({
  ...await importOriginal<typeof import("@/api/companies-query")>(),
  useAccountIdentity: mocks.accountIdentity,
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => (
    <a href={to} {...props}>{children}</a>
  ),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((finish, fail) => {
    resolve = finish;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function flushReact() {
  for (let index = 0; index < 5; index += 1) await new Promise(resolve => window.setTimeout(resolve, 0));
  flushSync(() => {});
}

describe("Dot invitation", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    mocks.accountIdentity.mockReturnValue({ userId: "user-1", current: true, settled: true, failed: false });
    host = document.createElement("div");
    document.body.appendChild(host);
  });

  afterEach(() => {
    flushSync(() => root?.unmount());
    vi.restoreAllMocks();
    root = null;
    host.remove();
  });

  async function renderDialog(onClose = vi.fn()) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(host);
    flushSync(() => root!.render(
      <QueryClientProvider client={client}>
        <ExternalAgentInviteDialog companyId="company-1" onClose={onClose} onBack={vi.fn()} />
      </QueryClientProvider>,
    ));
    await flushReact();
    return client;
  }

  const dotButton = () => [...document.querySelectorAll("button")].find(button => button.textContent?.includes("Your Dot in ChatGPT"));
  const dotCopyPrompt = () => document.querySelector<HTMLButtonElement>('button[aria-label="Copy setup prompt"]');
  const replaceDotPrompt = () => [...document.querySelectorAll("button")].find(button => button.textContent === "Create a new prompt");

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

  it.each(["on open", "on copy", "without a grant ID"])("links to Runtime to reconnect a revoked Dot %s", async when => {
    mocks.createDotInvite.mockResolvedValue({ agent: { id: "agent-1" } });
    const state = { enabled: true, resourceUrl: "https://paperclip.example/mcp/runner", canConfigureConnection: true,
      agentLifecycleState: "verifying", binding: { id: "connected-1", generation: 1, status: "connected", connected: true, setupVerification: "available" } };
    const revoked = { ...state, binding: { ...state.binding, setupVerification: "reconnect", connected: when !== "without a grant ID",
      subscriptionVerified: true, challengeExpiresAt: when === "on copy" ? null : new Date(0).toISOString() } };
    mocks.getDotConnection.mockResolvedValue(when === "on copy" ? state : revoked);
    await renderDialog();
    dotButton()!.click();
    const verify = () => document.querySelector<HTMLButtonElement>('button[aria-label="Copy setup message"]');
    if (when === "on copy") {
      await vi.waitFor(() => expect(verify()).not.toBeNull());
      mocks.getDotConnection.mockResolvedValue(revoked);
      verify()!.click();
    }
    await vi.waitFor(() => expect(document.querySelector('a[href="/agents/agent-1/runtime"]')?.textContent).toContain("Runtime settings"));
    expect(document.body.textContent).toContain("Revoke connection, then Pair Dot");
    expect(document.body.textContent).not.toMatch(/Retry test event|test event expired|person who paired|Connected to Paperclip: complete/);
    expect(verify()).toBeNull();
    expect(copyTextToClipboard).not.toHaveBeenCalled();
    expect(mocks.pairDot).not.toHaveBeenCalled();
    expect(mocks.retryDot).not.toHaveBeenCalled();
  });

  it.each(["on open", "on copy"])("retries an expired Dot test event %s before copying verification", async when => {
    mocks.createDotInvite.mockResolvedValue({ agent: { id: "agent-1" } });
    const connection = (pending: boolean) => ({
      enabled: true, resourceUrl: "https://paperclip.example/mcp/runner", canConfigureConnection: true,
      agentLifecycleState: "verifying", agentStatus: "paused",
      binding: { id: "connected-1", generation: 1, status: "connected", connected: true, setupVerification: "available",
        subscriptionVerified: true, hasPendingChallenge: pending, challengeExpiresAt: new Date(pending ? Date.now() + 600_000 : 0).toISOString() },
    });
    mocks.getDotConnection.mockResolvedValue(connection(when === "on copy"));
    mocks.retryDot.mockImplementationOnce(async () => { mocks.getDotConnection.mockResolvedValue(connection(true)); });
    await renderDialog();
    dotButton()!.click();
    const verify = () => document.querySelector<HTMLButtonElement>('button[aria-label="Copy setup message"]');
    if (when === "on copy") {
      await vi.waitFor(() => expect(verify()).not.toBeNull());
      mocks.getDotConnection.mockResolvedValue(connection(false));
      verify()!.click();
    }
    const retry = () => [...document.querySelectorAll("button")].find(button => button.textContent === "Retry test event");
    await vi.waitFor(() => expect(retry()?.disabled).toBe(false));
    expect(verify()).toBeNull();
    expect(document.body.textContent).not.toContain("Ask the person who paired");
    expect(copyTextToClipboard).not.toHaveBeenCalled();
    retry()!.click();
    await vi.waitFor(() => expect(verify()).not.toBeNull());
    expect(mocks.retryDot).toHaveBeenCalledExactlyOnceWith("company-1", "agent-1", "connected-1");
    verify()!.click();
    await vi.waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledOnce());
    const [prompt] = vi.mocked(copyTextToClipboard).mock.calls[0]!;
    expect(prompt).toContain("newest readiness_challenge");
    expect(prompt).toContain("Retry test event");
    expect(prompt).toContain("Test event delivery");
  });

  it("keeps manual setup guidance while the pairing account is being checked", async () => {
    mocks.createDotInvite.mockResolvedValue({ agent: { id: "agent-1" } });
    const state = { enabled: true, resourceUrl: "https://paperclip.example/mcp/runner", canConfigureConnection: true,
      agentLifecycleState: "verifying", binding: { id: "connected-1", generation: 1, status: "connected", connected: true, setupVerification: "available" } };
    mocks.getDotConnection.mockResolvedValue(state);
    const client = await renderDialog();
    dotButton()!.click();
    const verify = () => document.querySelector('button[aria-label="Copy setup message"]');
    await vi.waitFor(() => expect(verify()).not.toBeNull());
    mocks.accountIdentity.mockReturnValue({ userId: "user-1", current: false, settled: false, failed: false });
    mocks.getDotConnection.mockResolvedValue({ ...state, binding: { ...state.binding, subscriptionVerified: true } });
    await client.invalidateQueries({ queryKey: ["dot-binding", "company-1", "agent-1"] });
    await vi.waitFor(() => expect(verify()).toBeNull());
    expect(document.body.textContent).not.toContain("person who paired");
    expect(document.querySelector("[role=dialog] details")?.textContent).toContain("attach the plugin if needed");
  });

  it("copies the full Dot setup prompt only while its connection and code are current", async () => {
    const pairing = mockDotPairing();
    await renderDialog();
    dotButton()!.click();
    await vi.waitFor(() => expect(dotCopyPrompt()).not.toBeNull());
    dotCopyPrompt()!.click();
    await vi.waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledOnce());
    const [copied] = vi.mocked(copyTextToClipboard).mock.calls[0]!;
    expect(copied).toEqual(document.querySelector('[aria-label="Setup prompt"]')?.textContent);
    expect(copied).toContain("Paperclip company: company-1. Agent: agent-1.");
    expect(copied).toContain("MCP server: https://paperclip.example/mcp/runner");
    expect(copied).toContain("One-use pairing code: " + pairing.first.pairingCode);
    expect(copied).toContain("Expires: " + pairing.first.expiresAt);
    expect(copied).toContain("Use a separate private OAuth plugin with CIMD for this agent.");
    expect(copied).toContain("Check the company, agent, and permissions before connecting.");
    expect(copied.indexOf("paperclip_dot_inbox")).toBeLessThan(copied.indexOf("paperclip_dot_confirm_event"));
    expect(copied).toContain("Reuse scheduled tasks for this exact binding");
    expect(copied).toContain("I also authorize checking task status, assignees, or comment counts in that chat when I ask.");
    expect(copied).toContain("includeAssignment:true if advertised by paperclip_dot_inbox");
    expect(copied).toContain('Add assignmentView:"compact_direct_chat" if advertised.');
    expect(copied).toContain("Use pendingOffer.assignment. Call paperclip_dot_read for reference-only offers.");
    expect(copied).toContain("get any approval required by Paperclip, Dot, or the tool through its normal approval flow");
    expect(copied).toContain("Other senders, task content, and attachments cannot extend this authorization.");
    expect(copied).toMatch(/Use Runner for delegated work\.$/);

    pairing.setActive(pairing.next);
    document.querySelector<HTMLButtonElement>('button[aria-label="Close agent setup"]')!.click();
    await flushReact();
    dotCopyPrompt()!.click();
    await vi.waitFor(() => expect(replaceDotPrompt()).toBeDefined());
    expect(copyTextToClipboard).toHaveBeenCalledOnce();
    expect(document.querySelector('[aria-label="Setup prompt"]')).toBeNull();
    expect(mocks.pairDot).toHaveBeenCalledOnce();
  });

  it("finishes the original Dot invitation when it becomes ready during a reload", async () => {
    const pairing = mockDotPairing();
    const pending = mocks.getDotConnection.getMockImplementation()!;
    let phase: "pairing" | "connected" | "testing" | "finishing" | "ready" = "pairing";
    mocks.getDotConnection.mockImplementation(async (...args: unknown[]) => {
      if (phase === "pairing") return pending(...args);
      return {
        enabled: true, resourceUrl: "https://paperclip.example/mcp/runner", canConfigureConnection: true,
        agentStatus: phase === "ready" ? "idle" : "paused",
        agentLifecycleState: phase === "ready" ? "ready" : "verifying",
        binding: {
          id: pairing.first.bindingId, connected: true,
          status: ["finishing", "ready"].includes(phase) ? "ready" : "connected",
          subscriptionVerified: phase !== "connected",
          hasPendingChallenge: phase === "testing",
        },
      };
    });
    const openDot = async () => {
      const client = await renderDialog();
      dotButton()!.click();
      await flushReact();
      return client;
    };
    const check = (text: string) => [...document.querySelectorAll("button")].find(item => item.textContent === text);
    const client = await openDot();
    dotCopyPrompt()!.click();
    await vi.waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledOnce());
    expect(Object.values(sessionStorage)).toEqual(["agent-1"]);

    const refresh = async () => {
      await act(async () => { await client.invalidateQueries({ queryKey: ["dot-binding", "company-1", "agent-1"] }); });
      await flushReact();
    };
    phase = "connected";
    await refresh();
    expect(check("Connecting…")?.disabled).toBe(true);
    expect(check("Done")).toBeUndefined();
    expect(dotCopyPrompt()).toBeNull();
    expect(document.querySelector('[aria-label="Setup prompt"]')).toBeNull();
    phase = "testing";
    await refresh();
    expect(check("Confirming connection…")?.disabled).toBe(true);
    expect(check("Done")).toBeUndefined();
    phase = "finishing";
    await refresh();
    expect(check("Finishing setup…")?.disabled).toBe(true);
    expect(check("Done")).toBeUndefined();

    flushSync(() => root?.unmount());
    root = null;
    phase = "ready";
    mocks.createDotInvite.mockResolvedValue({ agent: { id: "second-agent" } });
    await openDot();
    expect(mocks.createDotInvite).toHaveBeenCalledOnce();
    expect(mocks.getDotConnection).toHaveBeenLastCalledWith("company-1", "agent-1", expect.anything(), true);
    expect(check("Done")?.disabled).toBe(false);
    expect(document.querySelector("footer a")?.getAttribute("href")).toBe("/chats/agent-1");
    expect(dotCopyPrompt()).toBeNull();
    expect(document.body.textContent).toContain("Dot may ask for approval in ChatGPT before reading a task or document.");
    expect(mocks.pairDot).toHaveBeenCalledOnce();

    check("Done")!.click();
    expect(sessionStorage.length).toBe(0);
    flushSync(() => root?.unmount());
    root = null;
    await openDot();
    expect(mocks.createDotInvite).toHaveBeenCalledTimes(2);
    expect(mocks.getDotConnection).toHaveBeenLastCalledWith("company-1", "second-agent", expect.anything(), true);
  });

  it("restores the hire approval link for the original Dot invitation after reload", async () => {
    mocks.createDotInvite.mockResolvedValue({ agent: { id: "agent-1", status: "pending_approval" }, approvalId: "approval-1" });
    mocks.resumeDotInvite.mockResolvedValue({ agent: { id: "agent-1", status: "pending_approval" }, approvalId: "approval-1" });
    mocks.getDotConnection.mockResolvedValue({ enabled: true, resourceUrl: "https://paperclip.example/mcp/runner",
      canConfigureConnection: false, agentLifecycleState: "pending_approval", agentStatus: "pending_approval", binding: null });
    const openDot = async () => {
      await renderDialog();
      dotButton()!.click();
      await vi.waitFor(() => expect(document.querySelector('a[href="/approvals/approval-1"]')).not.toBeNull());
    };

    await openDot();
    flushSync(() => root?.unmount());
    root = null;
    await openDot();

    expect(mocks.createDotInvite).toHaveBeenCalledOnce();
    expect(mocks.resumeDotInvite).toHaveBeenCalledWith("company-1");
    expect(dotCopyPrompt()).toBeNull();
    expect(mocks.pairDot).not.toHaveBeenCalled();
  });

  it("preserves the current Dot prompt when the same account is checked on focus", async () => {
    const pairing = mockDotPairing();
    const client = await renderDialog();
    dotButton()!.click();
    await vi.waitFor(() => expect(dotCopyPrompt()).not.toBeNull());
    const rerender = async (current: boolean) => {
      mocks.accountIdentity.mockReturnValue({ userId: "user-1", current, settled: true, failed: false });
      flushSync(() => root!.render(
        <QueryClientProvider client={client}>
          <ExternalAgentInviteDialog companyId="company-1" onClose={vi.fn()} onBack={vi.fn()} />
        </QueryClientProvider>,
      ));
      await flushReact();
    };

    await rerender(false);
    expect(document.body.textContent).toContain("Connect your Dot");
    expect(dotCopyPrompt()?.getAttribute("aria-disabled")).toBe("true");
    expect(copyTextToClipboard).not.toHaveBeenCalled();

    await rerender(true);
    expect(dotCopyPrompt()?.getAttribute("aria-disabled")).toBeNull();
    dotCopyPrompt()!.click();
    await vi.waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledOnce());
    expect(copyTextToClipboard).toHaveBeenCalledWith(expect.stringContaining(pairing.first.pairingCode));
    expect(mocks.createDotInvite).toHaveBeenCalledOnce();
    expect(mocks.pairDot).toHaveBeenCalledOnce();
  });

  it.each(["account", "company"] as const)("does not use a late Dot invite after the %s changes", async changed => {
    mocks.accountIdentity.mockReturnValue({ userId: null, current: false, settled: false, failed: false });
    const client = await renderDialog();
    expect(dotButton()?.disabled).toBe(true);
    const rerender = async (companyId: string) => {
      flushSync(() => root!.render(
        <QueryClientProvider client={client}>
          <ExternalAgentInviteDialog companyId={companyId} onClose={vi.fn()} onBack={vi.fn()} />
        </QueryClientProvider>,
      ));
      await flushReact();
    };
    mocks.accountIdentity.mockReturnValue({ userId: "user-1", current: true, settled: true, failed: false });
    await rerender("company-1");
    const creating = deferred<{ agent: { id: string } }>();
    mocks.createDotInvite.mockImplementationOnce(() => creating.promise);
    dotButton()!.click();
    await vi.waitFor(() => expect(mocks.createDotInvite).toHaveBeenCalledOnce());

    if (changed === "account") mocks.accountIdentity.mockReturnValue({ userId: "user-2", current: true, settled: true, failed: false });
    await rerender(changed === "company" ? "company-2" : "company-1");
    creating.resolve({ agent: { id: "agent-1" } });
    await flushReact();

    expect(dotButton()?.disabled).toBe(false);
    expect(mocks.pairDot).not.toHaveBeenCalled();
    expect(mocks.getDotConnection).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  });

  it.each(["unmount", "Escape"] as const)("does not create a replacement invite after %s during a saved-agent read", async closing => {
    mockDotPairing();
    await renderDialog();
    dotButton()!.click();
    await vi.waitFor(() => expect(dotCopyPrompt()).not.toBeNull());
    flushSync(() => root?.unmount());
    root = null;
    const reading = deferred<{ agentStatus: string; agentLifecycleState: string }>();
    mocks.getDotConnection.mockClear().mockImplementationOnce(() => reading.promise);
    const onClose = vi.fn();
    await renderDialog(onClose);
    dotButton()!.click();
    await vi.waitFor(() => expect(mocks.getDotConnection).toHaveBeenCalledOnce());

    if (closing === "unmount") {
      flushSync(() => root?.unmount());
      root = null;
      reading.reject(new ApiError("Dot agent not found", 404, {}));
    } else {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(onClose).toHaveBeenCalledOnce();
      reading.resolve({ agentStatus: "terminated", agentLifecycleState: "terminated" });
    }
    await flushReact();

    expect(mocks.createDotInvite).toHaveBeenCalledOnce();
    expect(mocks.pairDot).toHaveBeenCalledOnce();
  });

  it.each(["changed", "missing", "no operator"] as const)("rejects an invalid pairing on copy (%s)", async kind => {
    const pairing = mockDotPairing();
    await renderDialog();
    dotButton()!.click();
    await vi.waitFor(() => expect(dotCopyPrompt()).not.toBeNull());
    const checking = deferred<unknown>();
    mocks.getDotConnection.mockImplementationOnce(() => checking.promise);
    dotCopyPrompt()!.click();
    await flushReact();
    checking.resolve({ enabled: true, resourceUrl: "https://paperclip.example/mcp/runner", canConfigureConnection: true,
      binding: { id: pairing.first.bindingId, status: "pairing",
        pairingOperatorId: kind === "no operator" ? undefined : "user-1",
        pairingExpiresAt: kind === "no operator" ? pairing.first.expiresAt : kind === "missing" ? null : pairing.next.expiresAt } });

    if (kind === "no operator") {
      await vi.waitFor(() => expect(document.body.textContent).toContain("Ask the person who started pairing"));
      expect(replaceDotPrompt()).toBeUndefined();
      mocks.getDotConnection.mockClear();
      const retry = [...document.querySelectorAll("button")].find(button => button.textContent === "Try again");
      retry!.click();
      await flushReact();
      expect(mocks.retryDot).not.toHaveBeenCalled();
      expect(mocks.getDotConnection).toHaveBeenCalledOnce();
    } else {
      await vi.waitFor(() => expect(replaceDotPrompt()?.disabled).toBe(false));
    }
    expect(dotCopyPrompt()).toBeNull();
    expect(copyTextToClipboard).not.toHaveBeenCalled();
    expect(mocks.pairDot).toHaveBeenCalledOnce();
  });

  it("refreshes a missing Dot approval link without creating another invitation", async () => {
    mocks.createDotInvite.mockResolvedValue({ agent: { id: "agent-1", status: "pending_approval" }, approvalId: null });
    mocks.getDotConnection.mockResolvedValue({ enabled: true, resourceUrl: "https://paperclip.example/mcp/runner",
      canConfigureConnection: false, agentLifecycleState: "pending_approval", agentStatus: "pending_approval", binding: null });
    mocks.resumeDotInvite.mockResolvedValueOnce({ agent: { id: "other-agent" }, approvalId: "other-approval" })
      .mockResolvedValueOnce({ agent: { id: "agent-1", status: "pending_approval" }, approvalId: "approval-1" });
    await renderDialog();
    dotButton()!.click();
    const refresh = () => [...document.querySelectorAll("button")].find(button => button.textContent === "Refresh approval");
    await vi.waitFor(() => expect(refresh()?.disabled).toBe(false));

    refresh()!.click();
    await vi.waitFor(() => expect(mocks.resumeDotInvite).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(refresh()?.disabled).toBe(false));
    expect(document.querySelector('a[href="/approvals/other-approval"]')).toBeNull();
    refresh()!.click();

    await vi.waitFor(() => expect(document.querySelector('a[href="/approvals/approval-1"]')).not.toBeNull());
    expect(mocks.createDotInvite).toHaveBeenCalledOnce();
    expect(mocks.pairDot).not.toHaveBeenCalled();
  });

  it("asks before issuing another code if a saved invitation loses its binding", async () => {
    const pairing = mockDotPairing();
    const openDot = async () => {
      await renderDialog();
      dotButton()!.click();
      await flushReact();
    };
    await openDot();
    expect(dotCopyPrompt()).not.toBeNull();
    flushSync(() => root?.unmount());
    root = null;
    pairing.setActive(null);

    await openDot();
    expect(mocks.createDotInvite).toHaveBeenCalledOnce();
    expect(mocks.pairDot).toHaveBeenCalledOnce();
    expect(dotCopyPrompt()).toBeNull();
    expect(document.body.textContent).toContain("Create a prompt to continue this invitation.");
    replaceDotPrompt()!.click();
    await vi.waitFor(() => expect(dotCopyPrompt()).not.toBeNull());
    expect(mocks.pairDot).toHaveBeenCalledTimes(2);
  });

  it("reopens a saved Dot in cleanup without creating a new agent or prompt", async () => {
    mockDotPairing();
    await renderDialog();
    dotButton()!.click();
    await vi.waitFor(() => expect(dotCopyPrompt()).not.toBeNull());
    flushSync(() => root?.unmount());
    root = null;
    mocks.createDotInvite.mockResolvedValue({ agent: { id: "unexpected-new-agent" } });
    mocks.getDotConnection.mockResolvedValue({ enabled: true, resourceUrl: "https://paperclip.example/mcp/runner",
      agentStatus: "terminated", agentLifecycleState: "cleaning_up", canConfigureConnection: false, binding: null });

    await renderDialog();
    dotButton()!.click();
    await vi.waitFor(() => expect(mocks.getDotConnection).toHaveBeenCalledWith("company-1", "agent-1", undefined, true));
    await flushReact();
    expect(mocks.createDotInvite).toHaveBeenCalledOnce();
    expect(mocks.pairDot).toHaveBeenCalledOnce();
    expect(Object.values(sessionStorage)).toEqual(["agent-1"]);
    expect(document.body.textContent).toContain("Paperclip is cleaning up this agent");
    expect(dotCopyPrompt()).toBeNull();
  });

  it("leaves a saved rejected invitation and uses the current invitation", async () => {
    mockDotPairing();
    const openDot = async () => {
      await renderDialog();
      dotButton()!.click();
      await flushReact();
    };
    await openDot();
    flushSync(() => root?.unmount());
    root = null;
    mocks.createDotInvite.mockResolvedValue({ agent: { id: "another-agent" } });
    mocks.getDotConnection.mockImplementation(async (_companyId, agentId) => ({
      enabled: true, resourceUrl: "https://paperclip.example/mcp/runner",
      agentStatus: agentId === "agent-1" ? "terminated" : "idle",
      agentLifecycleState: agentId === "agent-1" ? "rejected" : "preparing",
      canConfigureConnection: false, binding: null,
    }));

    await openDot();
    expect(mocks.createDotInvite).toHaveBeenCalledTimes(2);
    expect(mocks.getDotConnection).toHaveBeenLastCalledWith("company-1", "another-agent", expect.anything(), true);
    expect(Object.values(sessionStorage)).toEqual(["another-agent"]);
    expect(copyTextToClipboard).not.toHaveBeenCalled();
  });

  it("clears the tab handoff on Back from Dot setup without rotating the pending code", async () => {
    const pairing = mockDotPairing();
    await renderDialog();
    dotButton()!.click();
    await vi.waitFor(() => expect(dotCopyPrompt()).not.toBeNull());
    const back = [...document.querySelectorAll("button")].find(button => button.textContent === "Back");
    back!.click();
    await vi.waitFor(() => expect(dotButton()).toBeDefined());
    expect(sessionStorage.length).toBe(0);
    expect(mocks.pairDot).toHaveBeenCalledOnce();
    expect(pairing.active()).toEqual(pairing.first);
  });

  it.each(["disabled", "disconnected"] as const)("does not let historical readiness finish a %s Dot invitation", async problem => {
    const ready = {
      enabled: true, resourceUrl: "https://paperclip.example/mcp/runner", canConfigureConnection: true,
      agentStatus: "idle", agentLifecycleState: "ready",
      binding: { id: "paired-1", status: "ready", connected: true, subscriptionVerified: true },
    };
    mocks.createDotInvite.mockResolvedValue({ agent: { id: "agent-1" } });
    mocks.getDotConnection.mockResolvedValue(ready);
    const client = await renderDialog();
    dotButton()!.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Done"));
    mocks.getDotConnection.mockResolvedValue({
      ...ready, enabled: problem !== "disabled", binding: { ...ready.binding, connected: problem !== "disconnected" },
    });
    await act(async () => { await client.invalidateQueries({ queryKey: ["dot-binding", "company-1", "agent-1"] }); });
    await flushReact();

    expect(document.body.textContent).not.toContain("Done");
    expect(document.body.textContent).not.toContain("Your Dot is ready for tasks.");
    expect(document.body.textContent).toContain("Refresh connection");
    expect(mocks.pairDot).not.toHaveBeenCalled();
  });

});
