// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { GrokConnection } from "@paperclipai/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { GrokBotConnection } from "./GrokBotConnection";
import { GrokBotSetup } from "./new-agent/GrokBotSetup";
import { Dialog, DialogContent } from "./ui/dialog";
import { grokBotApi } from "../api/grokBot";
import * as clipboard from "../lib/clipboard";
import { GROK_BOT_REFRESH_TOOLS_PROMPT } from "../lib/grok-bot-setup-prompt";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("../api/grokBot", () => ({ grokBotApi: { connection: vi.fn(), disconnect: vi.fn(), pair: vi.fn(), resume: vi.fn(), verify: vi.fn() } }));
vi.mock("../api/agents", () => ({ agentsApi: { list: vi.fn().mockResolvedValue([]) } }));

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
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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
    expect(container.textContent).not.toContain("Reply received: Yes");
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

it("copies the tool refresh prompt from Runtime for a connected Bot", async () => {
  vi.mocked(grokBotApi.connection).mockResolvedValue({ ...endedConnection, binding: { ...endedConnection.binding!, connected: true } });
  const writeClipboard = vi.spyOn(clipboard, "copyTextToClipboard").mockResolvedValue(undefined);
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

it("sends interrupted setup to Runtime when its existing binding lost access", async () => {
  const binding = { ...endedConnection.binding!, status: "connected" };
  vi.mocked(grokBotApi.connection).mockResolvedValue({ ...endedConnection, binding });
  vi.mocked(grokBotApi.resume).mockResolvedValue({ binding, approvalId: null,
    agent: { id: agentId, name: "Night Shift", botName: "Night Shift", role: "general", status: "active", reportsTo: null } });
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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
