// @vitest-environment jsdom

import { DOT_EVENT_INBOX_GUIDANCE } from "@paperclipai/shared/external-agent-guidance";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { focusManager, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DotRunnerConnection } from "./DotRunnerConnection";
import { ApiError } from "../api/api-error";
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from "../lib/connectivity";
import { dotConnectionQuery } from "../lib/dot-connection-query";
import { isVisibilityReconciledQuery } from "../lib/live-reconcile";
import { createAppQueryClient } from "../lib/query-client";
import { buildDotSetupPrompt } from "../lib/dot-setup-prompt";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const apiMock = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  delete: vi.fn(),
}));

vi.mock("../api/client", () => ({
  api: apiMock,
}));

const identity = vi.hoisted(() => ({ current: true, userId: "operator" }));
vi.mock("@/api/companies-query", () => ({ useAccountIdentity: () => identity }));
const copy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/clipboard", () => ({ copyTextToClipboard: copy }));

describe("DotRunnerConnection", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
    focusManager.setFocused(undefined);
    vi.useRealTimers();
    apiMock.get.mockReset();
    apiMock.post.mockReset();
    apiMock.delete.mockReset();
    copy.mockReset();
    identity.current = true;
    identity.userId = "operator";
  });

  function runtimeQueryClient() {
    return createAppQueryClient(
      { connectivity: createConnectivityStore({ browserOnline: true }) },
      { defaultOptions: { queries: { staleTime: 30_000, gcTime: 5 * 60_000, refetchOnWindowFocus: true } } },
    );
  }

  async function renderRuntime(queryClient: ReturnType<typeof runtimeQueryClient>, store?: ConnectivityStore) {
    const connection = <QueryClientProvider client={queryClient}>
      <DotRunnerConnection
        companyId="11111111-1111-4111-8111-111111111111"
        agentId="22222222-2222-4222-8222-222222222222"
      />
    </QueryClientProvider>;
    await act(async () => {
      root!.render(store ? <ConnectivityProvider store={store}>{connection}</ConnectivityProvider> : connection);
    });
  }

  async function renderConnection(queryClient = runtimeQueryClient(), store?: ConnectivityStore) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await renderRuntime(queryClient, store);
    for (let i = 0; i < 10 && !container.textContent?.includes("Event subscription:"); i++) {
      await act(async () => {
        if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
        else await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    return container;
  }

  it("refreshes a changed Dot connection and only disconnects the displayed binding when asked", async () => {
    const originalId = "33333333-3333-4333-8333-333333333333";
    const replacementId = "44444444-4444-4444-8444-444444444444";
    const path = "/companies/11111111-1111-4111-8111-111111111111/agents/22222222-2222-4222-8222-222222222222/dot-binding";
    const binding = { status: "ready", connected: true, subscriptionVerified: true };
    apiMock.get.mockResolvedValueOnce({ binding: { ...binding, id: originalId } })
      .mockResolvedValueOnce({ binding: { ...binding, id: replacementId } })
      .mockResolvedValue({ binding: null });
    const message = "The connection changed. Check its current status before disconnecting.";
    apiMock.delete.mockRejectedValueOnce(new ApiError(message, 409, { error: message }))
      .mockResolvedValueOnce(undefined);
    const el = await renderConnection();
    const disconnect = () => Array.from(el.querySelectorAll("button")).find(button => button.textContent === "Revoke connection");
    await act(async () => { disconnect()!.click(); });
    expect(apiMock.delete).toHaveBeenCalledExactlyOnceWith(`${path}?expectedBindingId=${originalId}`);
    await vi.waitFor(() => expect(el.querySelector('[role="alert"]')?.textContent).toContain(message));
    expect(el.textContent).not.toContain("Paperclip revoked this connection");
    expect(apiMock.get).toHaveBeenCalledTimes(2);
    await act(async () => { disconnect()!.click(); });
    expect(apiMock.delete).toHaveBeenNthCalledWith(2, `${path}?expectedBindingId=${replacementId}`);
    await vi.waitFor(() => expect(disconnect()).toBeUndefined());
  });

  it("rechecks an idle subscription at each server deadline and notices renewal without pairing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2040-01-01T00:00:00Z"));
    const ready = { status: "ready", connected: true, subscriptionVerified: true };
    let finishRenewal!: () => void;
    apiMock.get.mockResolvedValueOnce({ binding: { ...ready, subscriptionExpiresInMs: 60_000 } })
      .mockImplementationOnce(() => new Promise(resolve => {
        finishRenewal = () => resolve({ binding: { ...ready, subscriptionExpiresInMs: 90_000 } });
      }))
      .mockResolvedValueOnce({ binding: { ...ready, subscriptionVerified: false, subscriptionExpired: true } })
      .mockResolvedValue({ binding: { ...ready, subscriptionExpiresInMs: 60_000 } });
    const el = await renderConnection();
    const advance = (ms: number) => act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
    await advance(59_999);
    expect(apiMock.get).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(apiMock.get).toHaveBeenCalledTimes(2);
    await advance(10_000);
    await act(async () => finishRenewal());
    expect(el.textContent).toContain("Event subscription: verified");
    await advance(79_999);
    expect(apiMock.get).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(apiMock.get).toHaveBeenCalledTimes(3);
    await advance(1);
    expect(el.textContent).toContain("Event subscription: expired");
    expect(el.textContent).not.toContain("Test event delivery");
    await advance(5_000);
    expect(el.textContent).toContain("Event subscription: verified");
    expect(apiMock.post).not.toHaveBeenCalled();
  });

  it("rechecks on tab return and pauses after a failed read until refreshed", async () => {
    vi.useFakeTimers();
    const client = runtimeQueryClient();
    const binding = { status: "ready", connected: true };
    let failRead!: () => void;
    apiMock.get.mockResolvedValueOnce({ binding: { ...binding, subscriptionVerified: true, subscriptionExpiresInMs: 10_000 } })
      .mockImplementationOnce(() => new Promise((_, reject) => {
        failRead = () => reject(Object.assign(new Error("Access denied"), { status: 403 }));
      }))
      .mockResolvedValue({ binding: { ...binding, subscriptionVerified: false, subscriptionExpired: true } });
    const el = await renderConnection(client);
    focusManager.setFocused(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    expect(apiMock.get).toHaveBeenCalledTimes(1);
    await act(async () => {
      focusManager.setFocused(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(apiMock.get).toHaveBeenCalledTimes(2);
      const reconcile = client.invalidateQueries({ type: "active", predicate: isVisibilityReconciledQuery }, { cancelRefetch: false });
      expect(apiMock.get).toHaveBeenCalledTimes(2);
      failRead();
      await reconcile;
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(el.textContent).toContain("Connection updates paused");
    expect(el.textContent).not.toContain("Event subscription: verified");
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(apiMock.get).toHaveBeenCalledTimes(2);
    const refresh = Array.from(el.querySelectorAll("button")).find(button => button.textContent === "Refresh connection")!;
    await act(async () => {
      refresh.click();
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(el.textContent).toContain("Event subscription: expired");
  });

  it("explains who can renew when an expired subscription does not expose the renewal action", async () => {
    apiMock.get.mockResolvedValue({
      enabled: true,
      resourceUrl: "https://paperclip.example/mcp/runner",
      binding: {
        id: "33333333-3333-4333-8333-333333333333",
        status: "ready",
        connected: true,
        subscriptionVerified: false,
        subscriptionExpired: true,
        hasPendingChallenge: false,
      },
    });
    const el = await renderConnection();
    expect(el.textContent).toContain("Event subscription: expired");
    expect(el.textContent).toContain("Renewal requires an idle agent and a valid authorization.");
    expect(el.textContent).toContain("ask it to renew paperclip.dot.mailbox_updated with the existing plugin and callback");
    expect(el.textContent).toContain("If the plugin lost access");
    expect(el.querySelector('button[aria-label="Copy renewal prompt"]')).toBeNull();
    expect(el.textContent).not.toContain("Create a new prompt");
  });

  const idle = {
    enabled: true, canConfigureConnection: true, agentLifecycleState: "ready" as const, agentStatus: "idle",
    resourceUrl: "https://paperclip.example/mcp/runner",
    binding: { id: "33333333-3333-4333-8333-333333333333", generation: 7, chatOperatorId: "operator",
      status: "ready" as const, connected: true, subscriptionVerified: true, hasPendingChallenge: false,
      pairingExpiresAt: null, challengeExpiresAt: null },
  };

  it("explains why a terminated Dot cannot pair and keeps cleanup available", async () => {
    apiMock.get.mockResolvedValue({ ...idle, binding: null, agentStatus: "terminated",
      agentLifecycleState: "terminated", canConfigureConnection: false });
    const el = await renderConnection();
    expect(el.querySelector('[role="status"]')?.textContent).toContain("This agent has been terminated");
    expect([...el.querySelectorAll("button")].some(button => button.textContent === "Pair Dot")).toBe(false);
    expect(el.querySelector("summary")?.textContent).toBe("ChatGPT cleanup");
    expect(apiMock.post).not.toHaveBeenCalled();
  });

  it.each(["preparing", "verifying"])("allows Runtime pairing while Dot is %s", async agentLifecycleState => {
    apiMock.get.mockResolvedValue({ ...idle, binding: null, agentStatus: "paused", agentLifecycleState });
    const el = await renderConnection();
    expect([...el.querySelectorAll("button")].find(button => button.textContent === "Pair Dot")?.disabled).toBe(false);
    expect(el.textContent).not.toContain("Resume this agent");
  });

  const expiredConnection = {
    ...idle,
    binding: { ...idle.binding, companyId: "11111111-1111-4111-8111-111111111111", agentId: "22222222-2222-4222-8222-222222222222",
      chatOperatorId: undefined, subscriptionVerified: false, subscriptionExpired: true, subscriptionRenewalOperatorId: "operator" },
  };

  it("offers the pairing operator a scoped prompt to restore the expired subscription", async () => {
    apiMock.get.mockResolvedValue(expiredConnection);
    const el = await renderConnection();
    const button = el.querySelector<HTMLButtonElement>('button[aria-label="Copy renewal prompt"]');
    expect(button).not.toBeNull();
    await act(async () => button!.click());
    await vi.waitFor(() => expect(copy).toHaveBeenCalledOnce());
    expect(apiMock.get).toHaveBeenLastCalledWith(expect.stringContaining("/dot-binding"), expect.objectContaining({
      fresh: true, cache: "no-store",
    }));
    const prompt = copy.mock.calls[0]![0] as string;
    for (const value of [expiredConnection.binding.companyId, expiredConnection.binding.agentId, expiredConnection.binding.id,
      "generation=7", "responsibleUser.id=operator", "events/subscribe", "paperclip.dot.mailbox_updated"]) {
      expect(prompt).toContain(value);
    }
    expect(prompt).not.toMatch(/https?:|One-use pairing code:|I authorize|paperclip_dot_request_turn/);
    expect(apiMock.post).not.toHaveBeenCalled();
  });

  it.each([
    { ...expiredConnection, binding: { ...expiredConnection.binding, subscriptionRenewalOperatorId: undefined } },
    { ...expiredConnection, binding: { ...expiredConnection.binding, generation: 8 } },
    { ...expiredConnection, binding: { ...expiredConnection.binding, subscriptionExpired: false, subscriptionVerified: true } },
    { ...expiredConnection, agentStatus: "running" },
  ])("does not copy a subscription prompt for a changed connection (%#)", async changed => {
    apiMock.get.mockResolvedValueOnce(expiredConnection).mockResolvedValue(changed);
    const el = await renderConnection();
    const button = el.querySelector<HTMLButtonElement>('button[aria-label="Copy renewal prompt"]');
    expect(button).not.toBeNull();
    await act(async () => button!.click());
    expect(apiMock.get).toHaveBeenNthCalledWith(2, expect.stringContaining("/dot-binding"), expect.objectContaining({ fresh: true }));
    expect(copy).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("Restore task updates only for my existing Paperclip connection");
    expect(apiMock.post).not.toHaveBeenCalled();
  });

  it("hides the renewal action while connection updates are paused", async () => {
    const store = createConnectivityStore({ browserOnline: true });
    apiMock.get.mockResolvedValue(expiredConnection);
    const el = await renderConnection(runtimeQueryClient(), store);
    expect(el.querySelector('button[aria-label="Copy renewal prompt"]')).not.toBeNull();
    await act(async () => store.setBrowserOnline(false));
    expect(el.textContent).toContain("Connection updates paused");
    expect(el.querySelector('button[aria-label="Copy renewal prompt"]')).toBeNull();
  });

  it("does not offer renewal based on a cached expired binding before the board read", async () => {
    const client = runtimeQueryClient();
    client.setQueryData(dotConnectionQuery(
      expiredConnection.binding.companyId, expiredConnection.binding.agentId, "runtime", "operator",
    ).queryKey, { ...expiredConnection, recheckAt: null });
    let respond!: (value: typeof expiredConnection) => void;
    apiMock.get.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
    const el = await renderConnection(client);
    expect(el.textContent).toContain("Event subscription: expired");
    expect(el.querySelector('button[aria-label="Copy renewal prompt"]')).toBeNull();
    expect(apiMock.get).toHaveBeenCalledOnce();
    await act(async () => respond(expiredConnection));
    await vi.waitFor(() => expect(el.querySelector('button[aria-label="Copy renewal prompt"]')).not.toBeNull());
  });

  it("does not copy if the account changes during the fresh renewal check", async () => {
    let respond!: (value: typeof expiredConnection) => void;
    apiMock.get.mockResolvedValueOnce(expiredConnection)
      .mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }))
      .mockResolvedValue({ ...expiredConnection, binding: { ...expiredConnection.binding, subscriptionRenewalOperatorId: undefined } });
    const client = runtimeQueryClient();
    const el = await renderConnection(client);
    const button = el.querySelector<HTMLButtonElement>('button[aria-label="Copy renewal prompt"]');
    expect(button).not.toBeNull();
    await act(async () => button!.click());
    identity.userId = "other-operator";
    await renderRuntime(client);
    await act(async () => respond(expiredConnection));
    expect(el.querySelector('button[aria-label="Copy renewal prompt"]')).toBeNull();
    expect(copy).not.toHaveBeenCalled();
  });

  it("shows ChatGPT task cleanup after revoke, reload and re-pairing", async () => {
    apiMock.get.mockResolvedValue(idle);
    apiMock.delete.mockImplementationOnce(async () => {
      apiMock.get.mockResolvedValue({ ...idle, binding: null });
    });
    const el = await renderConnection();
    const button = (label: string) => [...el.querySelectorAll("button")].find(item => item.textContent === label);
    const checkCleanup = (view: HTMLElement) => {
      const summary = [...view.querySelectorAll("summary")].find(item => item.textContent === "ChatGPT cleanup");
      expect(summary).toBeDefined();
      const details = summary!.closest("details")!;
      expect(details.querySelector("a")?.getAttribute("href")).toBe("https://chatgpt.com/");
      expect(details.textContent).toContain("Settings → Notifications → Manage tasks");
      expect(details.textContent).toContain("Pause its mailbox listener and renewal tasks");
      expect(details.textContent).toContain("Leave tasks for other pairings running");
    };
    await act(async () => button("Revoke connection")!.click());
    await vi.waitFor(() => expect(button("Pair Dot")?.disabled).toBe(false));
    await vi.waitFor(() => expect(el.querySelector('[role="status"]')?.textContent ?? "").toContain("Paperclip revoked this connection"));
    checkCleanup(el);
    act(() => root!.unmount());
    el.remove();
    const reloaded = await renderConnection();
    checkCleanup(reloaded);
    expect(reloaded.textContent).not.toContain("Paperclip revoked this connection");

    apiMock.get.mockResolvedValue({ ...idle, binding: { ...idle.binding, id: "replacement", generation: 8 } });
    await act(async () => [...reloaded.querySelectorAll("button")].find(item => item.textContent === "Refresh connection")!.click());
    await vi.waitFor(() => expect(reloaded.textContent).toContain("Event subscription: verified"));
    checkCleanup(reloaded);
    expect(apiMock.delete).toHaveBeenCalledOnce();
    expect(apiMock.post).not.toHaveBeenCalled();
  });

  it("lets the operator copy just the chat instructions for an existing Dot without pairing again", async () => {
    apiMock.get.mockResolvedValue(idle);
    const el = await renderConnection();
    const button = el.querySelector<HTMLButtonElement>('button[aria-label="Copy chat instructions"]');
    expect(button).toBeTruthy();
    expect(copy).not.toHaveBeenCalled();
    await act(async () => button!.click());
    await vi.waitFor(() => expect(copy).toHaveBeenCalledOnce());
    expect(apiMock.get).toHaveBeenLastCalledWith(expect.stringContaining("/dot-binding"), expect.objectContaining({
      fresh: true, cache: "no-store",
    }));
    const text = copy.mock.calls[0]![0] as string;
    const setup = buildDotSetupPrompt({ companyId: "company", agentId: "agent", resourceUrl: idle.resourceUrl,
      pairingCode: "unused", expiresAt: "2030-01-01" });
    expect(text).toContain(setup.split("\n\n").find(part => part.includes("directChatReply"))!);
    expect(text).toContain(idle.binding.id);
    expect(text).toContain("generation=7");
    expect(text).not.toMatch(/OAuth|pairing code|subscribe|set_avatar|https:/i);
    expect(apiMock.post).not.toHaveBeenCalled();
    expect(apiMock.delete).not.toHaveBeenCalled();
  });

  it.each([{ generation: 8 }, { chatOperatorId: "other" }, { assignment: { status: "offered" } },
    { subscriptionVerified: false }, { connected: false }])("withholds the clipboard when the connection changes to %j", async change => {
    apiMock.get.mockResolvedValueOnce(idle).mockResolvedValue({ ...idle, binding: { ...idle.binding, ...change } });
    const el = await renderConnection();
    const button = el.querySelector<HTMLButtonElement>('button[aria-label="Copy chat instructions"]');
    expect(button).toBeTruthy();
    await act(async () => button!.click());
    await vi.waitFor(() => expect(apiMock.get).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(el.textContent).toContain("Chat instructions weren’t copied"));
    expect(copy).not.toHaveBeenCalled();
  });

  it("blocks copying if the agent started running before the click", async () => {
    apiMock.get.mockResolvedValueOnce(idle).mockResolvedValue({ ...idle, agentStatus: "running" });
    const el = await renderConnection();
    await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Copy chat instructions"]')!.click());
    await vi.waitFor(() => expect(el.textContent).toContain("Chat instructions weren’t copied"));
    expect(copy).not.toHaveBeenCalled();
  });

  it("leaves the clipboard alone during a failed check and can retry on the same pairing", async () => {
    apiMock.get.mockResolvedValueOnce(idle).mockRejectedValueOnce(new Error("Offline")).mockResolvedValue(idle);
    const el = await renderConnection();
    const button = el.querySelector<HTMLButtonElement>('button[aria-label="Copy chat instructions"]')!;
    await act(async () => button.click());
    await vi.waitFor(() => expect(el.textContent).toContain("Chat instructions weren’t copied"));
    expect(copy).not.toHaveBeenCalled();
    await act(async () => button.click());
    await vi.waitFor(() => expect(copy).toHaveBeenCalledOnce());
    expect(el.textContent).not.toContain("Chat instructions weren’t copied");
  });

  it("does not offer chat instructions from a different account's cached binding", async () => {
    apiMock.get.mockResolvedValue({ ...idle, binding: { ...idle.binding, chatOperatorId: "other" } });
    const el = await renderConnection();
    expect(el.textContent).toContain("Event subscription: verified");
    expect(el.querySelector('button[aria-label="Copy chat instructions"]')).toBeNull();
  });

  async function reopenManualSetup() {
    const resourceUrl = "https://paperclip.example/mcp/runner";
    const id = "33333333-3333-4333-8333-333333333333";
    const nextId = "44444444-4444-4444-8444-444444444444";
    const expiresAt = new Date(Date.now() + 300_000).toISOString();
    const state = { enabled: true, resourceUrl, canConfigureConnection: true,
      binding: { id, status: "pairing", pairingOperatorId: "operator", connected: false, subscriptionVerified: false, hasPendingChallenge: false } };
    const pending = { ...state, binding: { ...state.binding, id: nextId, pairingExpiresAt: expiresAt } };
    apiMock.get.mockResolvedValueOnce(state);
    apiMock.get.mockResolvedValue(pending);
    apiMock.post.mockResolvedValue({ bindingId: nextId, pairingCode: "fake-renewed-code", expiresAt });
    const client = runtimeQueryClient();
    const el = await renderConnection(client);
    const guide = el.querySelector("details")!;
    expect(guide.querySelector("summary")?.textContent).toBe("Set up the plugin manually");
    guide.open = true;
    const code = () => el.querySelector<HTMLButtonElement>('details button[aria-label="Copy pairing code"]');
    expect(code()).toBeNull();
    expect(guide.textContent).not.toContain("setup prompt preview");
    expect(el.textContent).not.toContain("Use your saved code");
    const renew = Array.from(el.querySelectorAll("button")).find(button => button.textContent === "Create a new prompt");
    expect(renew).toBeDefined();
    await act(async () => renew!.click());
    expect(apiMock.post).toHaveBeenCalledWith(
      "/companies/11111111-1111-4111-8111-111111111111/agents/22222222-2222-4222-8222-222222222222/dot-binding",
      { replaceBindingId: id },
    );
    expect(apiMock.delete).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(el.querySelector('button[aria-label="Set up with Dot"]')).not.toBeNull());
    expect(el.querySelector("details")?.open).toBe(true);
    return { el, client, code, state, nextId, pending };
  }

  it("copies the fresh code alone in Runtime and only verification after consent", async () => {
    const { el, code, state, nextId } = await reopenManualSetup();
    expect(code()).not.toBeNull();
    await act(async () => code()!.click());
    expect(copy).toHaveBeenCalledExactlyOnceWith("fake-renewed-code");
    expect(apiMock.get).toHaveBeenLastCalledWith(expect.stringContaining("/dot-binding"), expect.objectContaining({
      fresh: true, cache: "no-store",
    }));
    copy.mockClear();

    const connected = { ...state.binding, id: nextId, generation: 1, status: "connected", connected: true, setupVerification: "available" };
    apiMock.get.mockResolvedValue({ ...state, binding: connected });
    const refresh = Array.from(el.querySelectorAll("button")).find(button => button.textContent === "Refresh connection")!;
    await act(async () => refresh.click());
    await vi.waitFor(() => expect(el.textContent).toContain("Connection: connected"));
    expect(el.querySelector('[aria-label="Copy pairing code"]')).toBeNull();
    expect(document.body.textContent).not.toContain("fake-renewed-code");
    expect(el.querySelector("details")?.open).toBe(true);
    expect(el.querySelector("details")?.textContent).toContain("attach the plugin if needed");
    expect(el.querySelector("details")?.textContent).not.toContain("one-use code");
    const finish = el.querySelector<HTMLButtonElement>('button[aria-label="Copy verification prompt"]');
    expect(finish).not.toBeNull();
    await act(async () => finish!.click());
    await vi.waitFor(() => expect(copy).toHaveBeenCalledOnce());
    const prompt = copy.mock.calls[0]![0] as string;
    expect(prompt).toContain(`bindingId=${nextId}`);
    expect(prompt).toContain("paperclip_dot_confirm_event");
    expect(prompt).toContain("Reuse scheduled tasks for this exact binding");
    expect(prompt).not.toMatch(/fake-renewed-code|paperclip_dot_pair|paperclip_dot_set_avatar|I authorize|https?:/i);
    expect(apiMock.post).toHaveBeenCalledOnce();
    apiMock.get.mockResolvedValue({ ...state, binding: { ...connected, status: "ready", subscriptionVerified: true } });
    await act(async () => refresh.click());
    await vi.waitFor(() => expect(el.textContent).toContain("Connection: ready"));
    expect(el.querySelector('button[aria-label="Copy verification prompt"]')).toBeNull();
  });

  it.each(["binding", "expiry", "server", "lifecycle", "operator"])("blocks a code copy after a change in %s", async change => {
    const { code, pending } = await reopenManualSetup();
    const updated = { ...pending, binding: { ...pending.binding } };
    if (change === "binding") updated.binding.id = "another-binding";
    if (change === "expiry") updated.binding.pairingExpiresAt = new Date(0).toISOString();
    if (change === "server") updated.resourceUrl += "/other";
    if (change === "lifecycle") updated.canConfigureConnection = false;
    if (change === "operator") updated.binding.pairingOperatorId = "other";
    apiMock.get.mockResolvedValue(updated);
    await act(async () => code()!.click());
    await vi.waitFor(() => expect(code()).toBeNull());
    expect(copy).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("fake-renewed-code");
    expect(apiMock.post).toHaveBeenCalledOnce();
  });

  it("uses consent from a fresh read immediately without waiting for another refresh", async () => {
    const { el, code, pending } = await reopenManualSetup();
    apiMock.get.mockClear().mockResolvedValueOnce({
      ...pending, binding: { ...pending.binding, status: "connected", connected: true, pairingExpiresAt: null },
    }).mockReturnValueOnce(new Promise(() => {}));
    await act(async () => code()!.click());
    await vi.waitFor(() => expect(el.textContent).toContain("Connection: connected"));
    expect(el.textContent).not.toContain("Create a new prompt");
    expect(apiMock.get).toHaveBeenCalledOnce();
    expect(copy).not.toHaveBeenCalled();
  });

  function pauseNextConnectionRead(response: unknown) {
    let finish!: () => void;
    apiMock.get.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve(response); }));
    return finish;
  }

  it("checks local expiry again after the server responds before showing the code", async () => {
    const { code, el, pending } = await reopenManualSetup();
    const finish = pauseNextConnectionRead(pending);
    await act(async () => code()!.click());
    vi.setSystemTime(new Date(pending.binding.pairingExpiresAt));
    await act(async () => finish());
    expect(code()).toBeNull();
    expect(el.textContent).not.toContain("Use your saved code");
    expect(el.textContent).toContain("Create a new prompt");
    expect(document.body.textContent).not.toContain("fake-renewed-code");
    expect(copy).not.toHaveBeenCalled();
  });

  it("drops both Runtime copy actions if the account changes during a code check", async () => {
    const { client, code, el, pending } = await reopenManualSetup();
    const finish = pauseNextConnectionRead(pending);
    await act(async () => code()!.click());
    identity.userId = "someone-else";
    await renderRuntime(client);
    await act(async () => finish());
    expect(code()).toBeNull();
    expect(el.querySelector('[aria-label="Set up with Dot"]')).toBeNull();
    expect(copy).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("fake-renewed-code");
  });

  it("pauses copying after a failed check and rechecks the full prompt after refresh", async () => {
    const { code, el } = await reopenManualSetup();
    apiMock.get.mockRejectedValueOnce(new ApiError("Unavailable", 403, {}));
    await act(async () => code()!.click());
    expect(copy).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(el.textContent).toContain("Connection updates paused"));
    expect(code()).toBeNull();
    const refresh = [...el.querySelectorAll("button")].find(button => button.textContent === "Refresh connection")!;
    await act(async () => refresh.click());
    await vi.waitFor(() => expect(code()).not.toBeNull());
    apiMock.get.mockClear();
    await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Set up with Dot"]')!.click());
    expect(apiMock.get).toHaveBeenCalledOnce();
    expect(copy).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("fake-renewed-code"));
    expect(el.textContent).not.toContain("Connection updates paused");
  });

  const verifying = { enabled: true, resourceUrl: "https://paperclip.example/mcp/runner", canConfigureConnection: true,
    agentStatus: "paused", agentLifecycleState: "verifying" as const,
    binding: { id: "original", generation: 1, connected: true, status: "connected", subscriptionVerified: false, setupVerification: "available" as const,
      hasPendingChallenge: false, pairingExpiresAt: null, challengeExpiresAt: null } };

  it.each(["on open", "on copy", "without a grant ID"])("shows how to reconnect a revoked Dot %s before retrying any test", async when => {
    const revoked = { ...verifying, binding: { ...verifying.binding, setupVerification: "reconnect", connected: when !== "without a grant ID",
      subscriptionVerified: true, challengeExpiresAt: when === "on copy" ? null : new Date(0).toISOString() } };
    if (when === "on copy") apiMock.get.mockResolvedValueOnce(verifying);
    apiMock.get.mockResolvedValue(revoked);
    const el = await renderConnection();
    const verify = () => el.querySelector<HTMLButtonElement>('button[aria-label="Copy verification prompt"]');
    const button = (label: string) => [...el.querySelectorAll("button")].find(b => b.textContent === label);
    if (when === "on copy") await act(async () => verify()!.click());
    await vi.waitFor(() => expect(el.textContent).toContain("Revoke connection, then Pair Dot"));
    expect(el.textContent).not.toMatch(/test event expired|person who paired|Connection: connected/);
    expect(button("Test event delivery")).toBeUndefined();
    expect(verify()).toBeNull();
    expect(copy).not.toHaveBeenCalled();
    expect(apiMock.delete).not.toHaveBeenCalled();
    expect(apiMock.post).not.toHaveBeenCalled();
    apiMock.get.mockResolvedValue({ ...verifying, binding: null });
    apiMock.delete.mockResolvedValue(undefined);
    await act(async () => button("Revoke connection")!.click());
    await vi.waitFor(() => expect(button("Pair Dot")?.disabled).toBe(false));
    expect(apiMock.delete).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("expectedBindingId=original"));
  });

  it.each(["on open", "on copy"])("retries an expired Dot test event %s before copying verification", async when => {
    const connection = (pending: boolean) => ({ ...verifying, binding: { ...verifying.binding,
      subscriptionVerified: true, hasPendingChallenge: pending, challengeExpiresAt: new Date(pending ? Date.now() + 600_000 : 0).toISOString() } });
    apiMock.get.mockResolvedValue(connection(when === "on copy"));
    apiMock.post.mockImplementationOnce(async () => { apiMock.get.mockResolvedValue(connection(true)); });
    const el = await renderConnection();
    const verify = () => el.querySelector<HTMLButtonElement>('button[aria-label="Copy verification prompt"]');
    const retry = () => [...el.querySelectorAll("button")].find(button => button.textContent === "Test event delivery");
    if (when === "on copy") {
      apiMock.get.mockResolvedValue(connection(false));
      await act(async () => verify()!.click());
    }
    await vi.waitFor(() => expect(retry()?.disabled).toBe(false));
    expect(verify()).toBeNull();
    expect(el.textContent).toContain("test event expired");
    expect(el.textContent).not.toContain("Ask the person who paired");
    expect(copy).not.toHaveBeenCalled();
    await act(async () => retry()!.click());
    await vi.waitFor(() => expect(verify()).not.toBeNull());
    expect(retry()?.disabled).toBe(true);
    await act(async () => verify()!.click());
    await vi.waitFor(() => expect(copy).toHaveBeenCalledOnce());
    expect(copy.mock.calls[0]![0]).toContain("newest readiness_challenge");
    expect(copy.mock.calls[0]![0]).toContain("bindingId=original");
  });

  it("keeps manual setup guidance for the pairing operator during a failed refresh and revocation", async () => {
    apiMock.get.mockResolvedValue(verifying);
    const el = await renderConnection();
    const verify = () => el.querySelector('button[aria-label="Copy verification prompt"]');
    const button = (label: string) => [...el.querySelectorAll("button")].find(b => b.textContent === label)!;
    const expectPaused = () => {
      expect(verify()).toBeNull();
      expect(el.textContent).not.toContain("person who paired");
      expect(el.querySelector("details")?.textContent).toContain("attach the plugin if needed");
    };
    expect(verify()).not.toBeNull();
    apiMock.get.mockRejectedValueOnce(new ApiError("Unavailable", 403, {}));
    await act(async () => button("Refresh connection").click());
    await vi.waitFor(() => expect(el.textContent).toContain("Connection updates paused"));
    expectPaused();
    await act(async () => button("Refresh connection").click());
    await vi.waitFor(() => expect(verify()).not.toBeNull());
    let finish!: () => void;
    apiMock.delete.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    await act(async () => button("Revoke connection").click());
    try {
      await vi.waitFor(() => expect(button("Revoke connection").disabled).toBe(true));
      expectPaused();
    } finally {
      apiMock.get.mockResolvedValue({ ...verifying, binding: null });
      await act(async () => finish());
    }
  });

  it("directs a teammate to the pairing operator instead of offering verification", async () => {
    const client = runtimeQueryClient();
    const prior = dotConnectionQuery("11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "runtime", "original-operator");
    client.setQueryData(prior.queryKey, { ...verifying, recheckAt: null });
    apiMock.get.mockResolvedValue({ ...verifying, binding: { ...verifying.binding, setupVerification: "operator_required" } });
    const el = await renderConnection(client);
    expect(el.textContent).toContain("person who paired");
    expect(el.querySelector('button[aria-label="Copy verification prompt"]')).toBeNull();
    expect(el.textContent).toContain("Revoke connection");
  });

  it.each([{ generation: 2 }, { setupVerification: "operator_required" }, { setupVerification: undefined }])("blocks verification after a change to %j", async change => {
    apiMock.get.mockResolvedValueOnce(verifying)
      .mockResolvedValue({ ...verifying, binding: { ...verifying.binding, ...change } });
    const el = await renderConnection();
    el.querySelector("details")!.open = true;
    const finish = el.querySelector<HTMLButtonElement>('button[aria-label="Copy verification prompt"]');
    expect(finish).not.toBeNull();
    await act(async () => finish!.click());
    await vi.waitFor(() => expect(el.querySelector('details p[role="status"]')?.textContent).toContain("Refresh"));
    expect(apiMock.get).toHaveBeenLastCalledWith(expect.stringContaining("/dot-binding"), expect.objectContaining({
      fresh: true, cache: "no-store",
    }));
    expect(copy).not.toHaveBeenCalled();
  });

  it("keeps Dot setup short and explicitly scopes avatar import, replies, and task reads", () => {
    const prompt = buildDotSetupPrompt({
      companyId: "11111111-1111-4111-8111-111111111111",
      agentId: "22222222-2222-4222-8222-222222222222",
      resourceUrl: "https://paperclip.sandbox-qualification.paperclip.example/mcp/runner",
      pairingCode: "s".repeat(32),
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    expect(new TextEncoder().encode(prompt).length).toBeLessThan(3_300);
    expect(prompt).toContain("Check the company, agent, and permissions");
    expect(prompt.split("\n\n")[0]).toMatch(/I authorize you to .*copy your current Dot profile picture to this agent during setup/);
    expect(prompt).toContain("refreshBefore");
    expect(prompt).toContain("Renew with the same arguments by refreshBefore or after expiry");
    expect(prompt).toContain("without a new pairing");
    expect(prompt).toContain("Reuse scheduled tasks for this exact binding");
    expect(prompt).toContain("at most one listener and one renewal");
    expect(prompt).toContain("Never schedule inbox polling");
    expect(prompt).toContain(DOT_EVENT_INBOX_GUIDANCE);
    expect(prompt.indexOf("paperclip_dot_set_avatar")).toBeGreaterThan(prompt.lastIndexOf("paperclip_dot_confirm_event"));
    expect(prompt).toContain("I authorize routine text-only replies in the same Paperclip chat where I send you requests directly.");
    expect(prompt).toContain("I also authorize checking task status, assignees, or comment counts in that chat when I ask.");
    expect(prompt).toContain("includeAssignment:true if advertised");
    expect(prompt).toContain("Use pendingOffer.assignment. Call paperclip_dot_read for reference-only offers.");
    expect(prompt).toContain("Verify sender and destination with directChatReply");
    expect(prompt).toContain("Use existing read access.");
    expect(prompt).toContain("Use direct tools for lookups and edits I request in Dot. Use Runner for delegated work.");
    expect(prompt).toContain("For each action, get any approval required by Paperclip, Dot, or the tool through its normal approval flow.");
    expect(prompt).toContain("Accept the matching offer and reply in the same Paperclip chat.");
    expect(prompt).not.toContain("without asking me again");
  });
});
