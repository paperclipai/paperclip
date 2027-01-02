// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { GrokConnection, GrokInvitation } from "@paperclipai/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GrokBotConnection } from "./GrokBotConnection";
import { GrokBotSetup } from "./new-agent/GrokBotSetup";
import { Dialog, DialogContent } from "./ui/dialog";
import { grokBotApi } from "../api/grokBot";
import { authApi } from "../api/auth";
import * as clipboard from "../lib/clipboard";
import { queryKeys } from "../lib/queryKeys";
import { GROK_BOT_REFRESH_TOOLS_PROMPT } from "../lib/grok-bot-setup-prompt";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("../api/grokBot", () => ({ grokBotApi: { connection: vi.fn(), configure: vi.fn(), disconnect: vi.fn(), pair: vi.fn(), resume: vi.fn(), verify: vi.fn() } }));
vi.mock("../api/agents", () => ({ agentsApi: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/lib/router", () => ({ Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a> }));

const operator = { session: { id: "session", userId: "operator" }, user: { id: "operator", email: null, name: null, image: null } };
function operatorCache() {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  cache.setQueryData(queryKeys.auth.session, operator);
  return cache;
}

const companyId = "11111111-1111-4111-8111-111111111111";
const agentId = "22222222-2222-4222-8222-222222222222";
const bindingId = "33333333-3333-4333-8333-333333333333";
const touchedAt = "2026-12-01T12:00:00Z";
const endedConnection: GrokConnection = {
  enabled: true, resourceUrl: "https://paperclip.example/mcp/runner", canConfigureConnection: true,
  recoveryNeeded: false, agentStatus: "active", agentLifecycleState: "ready",
  binding: {
    id: bindingId, providerKind: "grok_bot", status: "ready", connected: false, wakeVerified: false,
    subscriptionVerified: false, hasPendingChallenge: false, pairingExpiresAt: null, challengeExpiresAt: null,
    routine: { bindingId, revision: 1, botName: "Night Shift", configured: true, verified: false,
      verifiedAt: touchedAt, lastContactAt: touchedAt, recoveryNeeded: false, lastExchange: {
        id: "old-exchange", kind: "verify", status: "acknowledged", httpStatus: 200,
        sentAt: touchedAt, acknowledgedAt: touchedAt, expiresAt: "2026-12-01T12:10:00Z",
      } },
  },
};

it("requires explicit cleanup of an ended Grok binding before reconnecting and hides its old success", async () => {
  let connection = endedConnection;
  vi.mocked(grokBotApi.connection).mockImplementation(async () => connection);
  vi.mocked(grokBotApi.disconnect).mockImplementation(async () => { connection = { ...connection, binding: null }; });
  const cache = operatorCache();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const button = (name: string) => Array.from(container.querySelectorAll("button")).find(el => el.textContent === name);
  try {
    await act(async () => { root.render(<QueryClientProvider client={cache}><GrokBotConnection companyId={companyId} agentId={agentId} /></QueryClientProvider>); });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain("Agent access ended.");
    });
    expect(container.textContent).not.toContain("Grok Bot acknowledged the connection check.");
    expect(button("Verify connection")).toBeUndefined();
    expect(button("Reconnect agent access")).toBeUndefined();
    expect(button("Disconnect agent access")).toBeDefined();
    expect(button("Copy tool refresh prompt")).toBeUndefined();
    await act(async () => { button("Disconnect agent access")!.click(); });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(button("Reconnect agent access")?.disabled).toBe(false);
    });
    expect(grokBotApi.disconnect).toHaveBeenCalledExactlyOnceWith(companyId, agentId, bindingId);
    expect(grokBotApi.pair).not.toHaveBeenCalled();
    expect(button("Copy tool refresh prompt")).toBeUndefined();
  } finally {
    act(() => root.unmount());
    cache.clear();
    container.remove();
    vi.clearAllMocks();
  }
});

it.each([false, true])("explains a terminated Grok agent with a retained binding: %s", async retained => {
  vi.mocked(grokBotApi.connection).mockResolvedValue({ ...endedConnection, agentStatus: "terminated",
    agentLifecycleState: "terminated", canConfigureConnection: false, binding: retained ? endedConnection.binding : null });
  const cache = operatorCache();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const button = (name: string) => Array.from(container.querySelectorAll("button")).find(el => el.textContent === name);
  try {
    await act(async () => root.render(<QueryClientProvider client={cache}><GrokBotConnection companyId={companyId} agentId={agentId} /></QueryClientProvider>));
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.querySelector('[role="status"]')?.textContent).toContain("This agent has been terminated");
    });
    expect(button("Reconnect agent access")).toBeUndefined();
    expect(!!button("Disconnect agent access")).toBe(retained);
    expect(container.textContent).not.toContain("then reconnect");
    expect(grokBotApi.pair).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    cache.clear();
    container.remove();
    vi.clearAllMocks();
  }
});

it.each([true, false])("keeps the Grok setup restriction after a failed refresh with connected=%s", async connected => {
  vi.mocked(grokBotApi.connection).mockResolvedValue({ ...endedConnection, agentStatus: "terminated",
    agentLifecycleState: "terminating", canConfigureConnection: false,
    binding: { ...endedConnection.binding!, connected } });
  const cache = operatorCache();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const button = (name: string) => Array.from(container.querySelectorAll("button")).find(el => el.textContent === name);
  try {
    await act(async () => root.render(<QueryClientProvider client={cache}><GrokBotConnection companyId={companyId} agentId={agentId} /></QueryClientProvider>));
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain("Paperclip is terminating this agent");
    });
    vi.mocked(grokBotApi.connection).mockRejectedValueOnce(new Error("Network unavailable"));
    await act(async () => cache.invalidateQueries({ queryKey: ["grok-binding"] }));
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
    });
    expect(button("Copy tool refresh prompt")).toBeUndefined();
    expect(button("Verify connection")).toBeUndefined();
    expect(button("Replace routine credentials")).toBeUndefined();
    expect(button("Disconnect agent access")?.disabled).toBe(false);
    expect(button("Reconnect agent access")).toBeUndefined();
    expect(container.textContent).not.toContain("then reconnect");
    expect(container.textContent).toContain("Paperclip is terminating this agent");
    expect(grokBotApi.pair).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    cache.clear();
    container.remove();
    vi.clearAllMocks();
  }
});

it("copies the tool refresh prompt from Runtime for a connected Bot", async () => {
  vi.mocked(grokBotApi.connection).mockResolvedValue({ ...endedConnection, binding: { ...endedConnection.binding!, connected: true } });
  const writeClipboard = vi.spyOn(clipboard, "copyTextToClipboard").mockResolvedValue(undefined);
  const cache = operatorCache();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const copyButton = () => Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Copy tool refresh prompt");
  try {
    await act(async () => { root.render(<QueryClientProvider client={cache}><GrokBotConnection companyId={companyId} agentId={agentId} /></QueryClientProvider>); });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(copyButton()).toBeDefined();
    });
    expect(container.textContent).toContain("briefly reconnects all installed MCP servers");
    await act(async () => { copyButton()!.click(); });
    expect(writeClipboard).toHaveBeenCalledExactlyOnceWith(GROK_BOT_REFRESH_TOOLS_PROMPT);
  } finally {
    act(() => root.unmount());
    cache.clear();
    container.remove();
    writeClipboard.mockRestore();
    vi.clearAllMocks();
  }
});

describe("Grok invitation pairing", () => {
  let connection: GrokConnection;
  let firstExpiry: string | undefined;
  const cleanup: Array<() => void> = [];
  const mountTab = async (surface: "setup" | "runtime" = "setup") => {
    const cache = operatorCache();
    const close = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);
    cleanup.push(() => { act(() => root.unmount()); cache.clear(); });
    const render = (company: string) => act(async () => {
      root.render(<QueryClientProvider client={cache}><Dialog open>
        {surface === "runtime" ? <GrokBotConnection companyId={company} agentId={agentId} />
          : <GrokBotSetup companyId={company} companyName="Paperclip" onBack={vi.fn()} onClose={close} />}
      </Dialog></QueryClientProvider>);
    });
    await render(companyId);
    return {
      cache, container, render, close,
      code: () => container.querySelector<HTMLInputElement>('input[type="password"]')?.value,
      copy: () => container.querySelector<HTMLButtonElement>('[aria-label="Copy pairing code"]'),
      replace: () => Array.from(container.querySelectorAll("button")).find(el => el.textContent === "Replace pairing code"),
    };
  };
  const settle = async (check: () => void) => vi.waitFor(async () => {
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    check();
  }, { interval: 10 });

  beforeEach(() => {
    vi.useFakeTimers();
    firstExpiry = undefined;
    connection = { ...endedConnection, binding: null };
    vi.mocked(grokBotApi.connection).mockImplementation(async () => connection);
    vi.mocked(grokBotApi.resume).mockImplementation(async (): Promise<GrokInvitation> => ({
      binding: connection.binding, approvalId: connection.agentStatus === "pending_approval" ? "approval" : null,
      agent: { id: agentId, name: "Night Shift", botName: "Night Shift", role: "general", status: connection.agentStatus, reportsTo: null },
    }));
    let issued = 0;
    vi.mocked(grokBotApi.pair).mockImplementation(async (_company, _agent, replaceId) => {
      if (connection.binding?.id !== replaceId || connection.binding?.connected) throw new Error("Binding changed");
      const id = `binding-${++issued}`;
      const expiresAt = issued === 1 && firstExpiry !== undefined ? firstExpiry : new Date(Date.now() + 2000).toISOString();
      connection = { ...connection, binding: { ...endedConnection.binding!, id, status: "pairing", pairingExpiresAt: expiresAt, routine: null } };
      return { bindingId: id, pairingCode: `code-${issued}`, expiresAt };
    });
  });
  afterEach(() => {
    for (const dispose of cleanup.splice(0)) dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it.each([false, true])("shows the blocked Grok invitation without setup controls, connected=%s", async connected => {
    connection = { ...endedConnection, agentStatus: "terminated", agentLifecycleState: "cleaning_up", canConfigureConnection: false,
      binding: connected ? { ...endedConnection.binding!, connected: true, routine: { ...endedConnection.binding!.routine!, configured: false } } : null };
    const tab = await mountTab();
    const button = (name: string) => Array.from(tab.container.querySelectorAll("button")).find(el => el.textContent === name);
    await settle(() => expect(tab.container.textContent).toContain("Paperclip is cleaning up this agent"));
    expect(tab.container.querySelector('button[aria-label="Copy connection instructions"]')).toBeNull();
    expect(tab.container.querySelector('button[aria-label="Copy routine instructions"]')).toBeNull();
    expect(button("Continue")).toBeUndefined();
    const reads = vi.mocked(grokBotApi.connection).mock.calls.length;
    await act(async () => button("Check status")!.click());
    await settle(() => expect(vi.mocked(grokBotApi.connection).mock.calls.length).toBeGreaterThan(reads));
    await act(async () => button("Save & exit")!.click());
    expect(grokBotApi.pair).not.toHaveBeenCalled();
    expect(grokBotApi.configure).not.toHaveBeenCalled();
    expect(grokBotApi.verify).not.toHaveBeenCalled();
  });

  it("does not save typed Grok routine credentials after setup becomes blocked", async () => {
    connection = { ...endedConnection, binding: { ...endedConnection.binding!, connected: true,
      routine: { ...endedConnection.binding!.routine!, configured: false } } };
    const tab = await mountTab();
    const button = (name: string) => Array.from(tab.container.querySelectorAll("button")).find(el => el.textContent === name);
    const fields = () => tab.container.querySelectorAll<HTMLInputElement>('input[type="password"]');
    await settle(() => expect(fields()).toHaveLength(2));
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      for (const [field, value] of [[fields()[0]!, "https://example.test/routine"], [fields()[1]!, "fixture-key"]] as const) {
        setValue.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    expect(button("Continue")?.disabled).toBe(false);

    connection = { ...connection, agentStatus: "terminated", agentLifecycleState: "terminating", canConfigureConnection: false };
    await act(async () => tab.cache.invalidateQueries({ queryKey: ["grok-binding"] }));
    await settle(() => expect(tab.container.textContent).toContain("Paperclip is terminating this agent"));
    expect(fields()).toHaveLength(0);
    await act(async () => button("Save & exit")!.click());
    expect(tab.close).toHaveBeenCalledOnce();
    expect(grokBotApi.configure).not.toHaveBeenCalled();
  });

  it.each([
    ["mailbox_updated", "accepted", "offered", "The routine received the mailbox update. Grok Bot hasn’t acknowledged it.", "Waiting for Grok Bot to accept this assignment."],
    ["mailbox_updated", "acknowledged", "offered", "Grok Bot acknowledged the mailbox update.", "Waiting for Grok Bot to accept this assignment."],
    ["mailbox_updated", "acknowledged", "accepted", "Grok Bot acknowledged the mailbox update.", "Grok Bot accepted this assignment."],
    ["verify", "acknowledged", null, "Grok Bot acknowledged the connection check.", null],
    ["authority_revoked", "acknowledged", null, "Grok Bot acknowledged the revocation notice.", null],
  ] as const)("keeps %s delivery (%s) distinct from assignment status (%s)", async (kind, status, work, notice, task) => {
    const routine = endedConnection.binding!.routine!;
    connection = { ...endedConnection, binding: { ...endedConnection.binding!, connected: true, wakeVerified: true,
      routine: { ...routine, verified: true, lastExchange: { ...routine.lastExchange!, kind, status,
        acknowledgedAt: status === "acknowledged" ? touchedAt : null } },
      assignment: work && { id: "assignment", runId: "run", status: work, lastActivityAt: touchedAt, attentionRequired: false },
    } };
    const { container } = await mountTab("runtime");
    await settle(() => expect(container.textContent).toContain("Agent access connected."));
    expect(container.textContent).toContain(notice);
    expect(container.textContent).not.toMatch(/Reply received|Awaiting acknowledgement/);
    if (task) expect(container.textContent).toContain(task);
    else expect(container.textContent).not.toContain("Stop Paperclip work");
  });

  const startPairing = async (surface: "setup" | "runtime") => {
    const first = await mountTab(surface);
    if (surface === "runtime") {
      const reconnect = () => Array.from(first.container.querySelectorAll("button")).find(el => el.textContent === "Reconnect agent access");
      await settle(() => expect(reconnect()?.disabled).toBe(false));
      await act(async () => { reconnect()!.click(); });
    }
    await settle(() => expect(first.code()).toBe("code-1"));
    return first;
  };

  it("clears a Runtime code when another operator opens the same agent in place", async () => {
    const tab = await startPairing("runtime");
    await act(async () => {
      tab.cache.setQueryData(queryKeys.auth.session, { user: { id: "other-operator" } });
      await vi.advanceTimersByTimeAsync(10);
    });
    await settle(() => expect(tab.replace()?.disabled).toBe(false));
    expect(tab.copy()).toBeNull();
    expect(tab.code()).toBeUndefined();
  });

  it.each(["setup", "runtime"] as const)("keeps the %s code until another tab explicitly replaces it and hides stale copy on poll", async surface => {
    const write = vi.spyOn(clipboard, "copyTextToClipboard").mockResolvedValue(undefined);
    const first = await startPairing(surface);
    const second = await mountTab();
    await settle(() => expect(second.replace()?.disabled).toBe(false));
    expect(grokBotApi.pair).toHaveBeenCalledExactlyOnceWith(companyId, agentId, undefined);
    expect(second.copy()).toBeNull();
    await act(async () => { second.replace()!.click(); });
    await settle(() => expect(second.code()).toBe("code-2"));
    expect(grokBotApi.pair).toHaveBeenLastCalledWith(companyId, agentId, "binding-1");
    await act(async () => { second.copy()!.click(); });
    expect(write).toHaveBeenCalledExactlyOnceWith("code-2");
    await act(async () => { await first.cache.refetchQueries({ queryKey: ["grok-binding", companyId, agentId] }); });
    await settle(() => expect(first.copy()).toBeNull());
    expect(first.code()).toBeUndefined();
    expect(first.replace()?.disabled).toBe(false);
    expect(grokBotApi.pair).toHaveBeenCalledTimes(2);
  });

  it.each(["expired", "invalid", "out-of-range"])("stops after one request when a code arrives with an %s timestamp and allows manual recovery", async expiry => {
    firstExpiry = expiry === "invalid" ? "invalid" : new Date(Date.now() + (expiry === "expired" ? -2500 : 2 ** 32)).toISOString();
    const tab = await mountTab();
    await settle(() => expect(tab.replace()?.disabled).toBe(false));
    expect(grokBotApi.pair).toHaveBeenCalledOnce();
    expect(tab.container.textContent).toMatch(/clock/i);
    expect(tab.copy()).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(grokBotApi.pair).toHaveBeenCalledOnce();
    await act(async () => { tab.replace()!.click(); });
    await settle(() => expect(tab.code()).toBe("code-2"));
    expect(grokBotApi.pair).toHaveBeenLastCalledWith(companyId, agentId, "binding-1");
    expect(tab.container.textContent).not.toMatch(/clock/i);
  });

  it("renews its own expired code once but leaves a newer pending binding alone", async () => {
    const tab = await mountTab();
    await settle(() => expect(tab.code()).toBe("code-1"));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    await settle(() => expect(tab.code()).toBe("code-2"));
    expect(grokBotApi.pair).toHaveBeenLastCalledWith(companyId, agentId, "binding-1");
    let finishRead!: (value: GrokConnection) => void;
    vi.mocked(grokBotApi.connection).mockImplementationOnce(() => new Promise<GrokConnection>(resolve => { finishRead = resolve; }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    await settle(() => expect(tab.copy()).toBeNull());
    connection = { ...connection, binding: { ...connection.binding!, id: "other-tab" } };
    await act(async () => { finishRead(connection); });
    await settle(() => expect(tab.replace()?.disabled).toBe(false));
    expect(tab.copy()).toBeNull();
    expect(grokBotApi.pair).toHaveBeenCalledTimes(2);
  });

  it("issues a first code after approval and stops renewal when authorization wins the expiry race", async () => {
    connection = { ...connection, agentStatus: "pending_approval", canConfigureConnection: false };
    const tab = await mountTab();
    await settle(() => expect(tab.container.querySelector("a")?.getAttribute("href")).toBe("/approvals/approval"));
    expect(grokBotApi.pair).not.toHaveBeenCalled();
    connection = { ...connection, agentStatus: "active", canConfigureConnection: true };
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    await settle(() => expect(tab.code()).toBe("code-1"));
    connection = { ...connection, binding: { ...connection.binding!, status: "connected", connected: true } };
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    await settle(() => expect(tab.container.textContent).toContain("Agent access connected."));
    expect(tab.copy()).toBeNull();
    expect(tab.replace()).toBeUndefined();
    expect(grokBotApi.pair).toHaveBeenCalledExactlyOnceWith(companyId, agentId, undefined);
  });

  it.each(["before", "during"])("preserves the code issued %s a check of the same operator", async timing => {
    const issue = vi.mocked(grokBotApi.pair).getMockImplementation()!;
    let finishIssuing!: () => void;
    if (timing === "during") vi.mocked(grokBotApi.pair).mockImplementationOnce(async (...args) => {
      await new Promise<void>(resolve => { finishIssuing = resolve; });
      return issue(...args);
    });
    const tab = await mountTab();
    if (timing === "before") await settle(() => expect(tab.code()).toBe("code-1"));
    else await settle(() => expect(grokBotApi.pair).toHaveBeenCalledOnce());
    let confirmAccount!: () => void;
    vi.spyOn(authApi, "getSession").mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { confirmAccount = resolve; });
      return operator;
    });
    await act(async () => { void tab.cache.invalidateQueries({ type: "active" }); });
    await settle(() => expect(tab.container.textContent).toContain("Checking your account"));
    expect(tab.copy()).toBeNull();
    if (timing === "during") await act(async () => { finishIssuing(); await vi.advanceTimersByTimeAsync(10); });
    await act(async () => { confirmAccount(); });
    await settle(() => expect(tab.code()).toBe("code-1"));
    expect(grokBotApi.pair).toHaveBeenCalledOnce();
  });

  it.each(["company", "operator"])("drops the previous code and renewal when the %s changes", async scope => {
    const tab = await mountTab();
    await settle(() => expect(tab.code()).toBe("code-1"));
    vi.mocked(grokBotApi.resume).mockResolvedValue(null);
    if (scope === "company") await tab.render("other-company");
    else await act(async () => { tab.cache.setQueryData(queryKeys.auth.session, { user: { id: "other-operator" } }); });
    await settle(() => expect(tab.container.textContent).toContain("Bot name in Grok"));
    expect(tab.copy()).toBeNull();
    expect(tab.container.querySelector("input")?.value).toBe("");
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    expect(grokBotApi.pair).toHaveBeenCalledOnce();
  });

  it("discards a late invitation from the previous operator", async () => {
    let finishResume!: (value: GrokInvitation) => void;
    vi.mocked(grokBotApi.resume).mockImplementationOnce(() => new Promise<GrokInvitation>(resolve => { finishResume = resolve; }))
      .mockResolvedValue(null);
    const tab = await mountTab();
    await settle(() => expect(tab.container.textContent).toContain("Restoring saved setup"));
    await act(async () => { tab.cache.setQueryData(queryKeys.auth.session, { user: { id: "other-operator" } }); });
    await settle(() => expect(tab.container.textContent).toContain("Bot name in Grok"));
    await act(async () => {
      finishResume({ binding: null, approvalId: null,
        agent: { id: agentId, name: "Night Shift", botName: "Night Shift", role: "general", status: "active", reportsTo: null } });
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(tab.container.querySelector("input")?.value).toBe("");
    expect(tab.copy()).toBeNull();
  });

  it("saves credentials against the last confirmed binding after a failed background read", async () => {
    connection = { ...connection, binding: { ...endedConnection.binding!, status: "connected", connected: true, routine: null } };
    vi.mocked(grokBotApi.configure).mockResolvedValue(endedConnection.binding!.routine!);
    const tab = await mountTab();
    await settle(() => expect(tab.container.textContent).toContain("Copy routine instructions"));
    const values = ["https://example.test/hook", "test-key"];
    await act(async () => {
      tab.container.querySelectorAll("input").forEach((input, index) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, values[index]);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    });
    vi.mocked(grokBotApi.connection).mockRejectedValueOnce(new Error("Connection read failed"));
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    await settle(() => expect(tab.container.querySelector('[role="alert"]')).not.toBeNull());
    const save = Array.from(tab.container.querySelectorAll("button")).find(el => el.textContent === "Save & exit");
    await act(async () => { save!.click(); });
    expect(grokBotApi.configure).toHaveBeenCalledExactlyOnceWith(companyId, agentId, {
      bindingId, expectedRevision: 0, botName: "Night Shift", webhookUrl: values[0], webhookKey: values[1],
    });
  });
});

it("sends interrupted setup to Runtime when its existing binding lost access", async () => {
  const binding = { ...endedConnection.binding!, status: "connected" };
  vi.mocked(grokBotApi.connection).mockResolvedValue({ ...endedConnection, binding });
  vi.mocked(grokBotApi.resume).mockResolvedValue({ binding, approvalId: null,
    agent: { id: agentId, name: "Night Shift", botName: "Night Shift", role: "general", status: "active", reportsTo: null } });
  const cache = operatorCache();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<QueryClientProvider client={cache}><Dialog open><DialogContent>
      <GrokBotSetup companyId={companyId} companyName="Paperclip" onBack={vi.fn()} onClose={vi.fn()} />
    </DialogContent></Dialog></QueryClientProvider>); });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(document.body.textContent).toContain("Agent access ended.");
    });
    const buttons = Array.from(document.body.querySelectorAll("button"));
    expect(buttons.find(button => button.textContent === "Continue")?.disabled).toBe(true);
    expect(buttons.find(button => button.textContent === "Save & exit")?.disabled).toBe(false);
    expect(grokBotApi.pair).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    cache.clear();
    container.remove();
    vi.clearAllMocks();
  }
});

it("completes saved setup when a later assignment supersedes the verification exchange", async () => {
  const previous = endedConnection.binding!;
  const binding = { ...previous, connected: true, wakeVerified: true, routine: {
    ...previous.routine!, verified: true, lastExchange: {
      ...previous.routine!.lastExchange!, id: "assignment-exchange", kind: "mailbox_updated" as const,
      status: "accepted" as const, acknowledgedAt: null, expiresAt: "2099-01-01T00:00:00Z",
    },
  } };
  vi.mocked(grokBotApi.connection).mockResolvedValue({ ...endedConnection, binding });
  vi.mocked(grokBotApi.resume).mockResolvedValue({ binding, approvalId: null,
    agent: { id: agentId, name: "Night Shift", botName: "Night Shift", role: "general", status: "active", reportsTo: null } });
  const cache = operatorCache();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const close = vi.fn();
  const done = () => Array.from(document.body.querySelectorAll("button")).find(button => button.textContent === "Done");
  try {
    await act(async () => { root.render(<QueryClientProvider client={cache}><Dialog open><DialogContent>
      <GrokBotSetup companyId={companyId} companyName="Paperclip" onBack={vi.fn()} onClose={close} />
    </DialogContent></Dialog></QueryClientProvider>); });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(done()?.disabled).toBe(false);
      const checks = document.querySelector('[aria-label="Grok connection checks"]');
      expect(checks?.textContent).toContain("Connection check delivered");
      expect(checks?.textContent).toContain("Check acknowledged");
      expect(checks?.textContent).not.toContain("Assignment delivered");
    });
    await act(async () => { done()!.click(); });
    expect(close).toHaveBeenCalledOnce();
    expect(grokBotApi.verify).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    cache.clear();
    container.remove();
    vi.clearAllMocks();
  }
});

it.each(["acknowledged", "accepted"] as const)("verifies again after %s delivery and reuses the ID after a lost response", async firstStatus => {
  const lastRoutine = endedConnection.binding!.routine!;
  const routineResult = (id: string, status: "acknowledged" | "accepted") => {
    const time = new Date(Date.parse(touchedAt) + ["old-exchange", "first", "second", "third"].indexOf(id) * 1000).toISOString();
    const acknowledgedAt = status === "acknowledged" ? time : null;
    return { ...lastRoutine, verified: status === "acknowledged", verifiedAt: acknowledgedAt,
      lastExchange: { ...lastRoutine.lastExchange!, id, status, sentAt: time, acknowledgedAt, expiresAt: "2099-01-01T00:00:00Z" } };
  };
  let connection: GrokConnection = { ...endedConnection,
    binding: { ...endedConnection.binding!, connected: true, routine: routineResult("old-exchange", "acknowledged") } };
  const verify = vi.mocked(grokBotApi.verify).mockReset();
  const complete = (id: string) => {
    const routine = routineResult(id, "acknowledged");
    connection = { ...connection, binding: { ...connection.binding!, routine } };
    return routine;
  };
  vi.mocked(grokBotApi.connection).mockImplementation(async () => connection);
  verify.mockImplementationOnce(async () => firstStatus === "accepted" ? routineResult("first", "accepted") : complete("first"))
    .mockImplementationOnce(async () => complete("second"))
    .mockRejectedValueOnce(new Error("Verification response lost"))
    .mockImplementationOnce(async () => complete("third"));
  const cache = operatorCache();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const button = () => Array.from(container.querySelectorAll("button")).find(el => el.textContent === "Verify connection");
  const waitForButton = (disabled: boolean) => vi.waitFor(async () => {
    await act(async () => {});
    expect(button()?.disabled).toBe(disabled);
  });
  const click = async () => { await waitForButton(false); await act(async () => { button()!.click(); }); };
  const waitForCall = (count: number) => vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(count));
  const waitForReceipt = (id: string) => vi.waitFor(async () => {
    await act(async () => {});
    expect(container.textContent).toContain(new Date(routineResult(id, "acknowledged").verifiedAt!).toLocaleString());
  });
  try {
    await act(async () => { root.render(<QueryClientProvider client={cache}><GrokBotConnection companyId={companyId} agentId={agentId} /></QueryClientProvider>); });
    await click();
    await waitForCall(1);
    if (firstStatus === "accepted") {
      // Refetch still shows the old successful exchange. Only the new check's
      // durable acknowledgement should allow another challenge.
      await vi.waitFor(() => expect(grokBotApi.connection).toHaveBeenCalledTimes(2));
      await waitForButton(true);
      expect(container.textContent).toContain("Waiting for an authenticated reply to the new check.");
      expect(container.textContent).not.toContain("Routine round trip verified.");
      await act(async () => { button()!.click(); });
      expect(verify).toHaveBeenCalledTimes(1);
      complete("first");
      await act(async () => { await cache.refetchQueries({ queryKey: ["grok-binding", companyId, agentId] }); });
    }
    await waitForReceipt("first");
    await click();
    await waitForCall(2);
    expect(verify.mock.calls[1]![3]).not.toBe(verify.mock.calls[0]![3]);
    await waitForReceipt("second");
    await click();
    await waitForCall(3);
    expect(verify.mock.calls[2]![3]).not.toBe(verify.mock.calls[1]![3]);
    await vi.waitFor(() => expect(container.textContent).toContain("Verification response lost"));
    await click();
    await waitForCall(4);
    expect(verify.mock.calls[3]![3]).toBe(verify.mock.calls[2]![3]);
  } finally {
    act(() => root.unmount());
    cache.clear();
    container.remove();
    verify.mockReset();
    vi.clearAllMocks();
  }
});
