// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoundlessSignIn } from "./BoundlessSignIn";

const startBoundlessSignIn = vi.fn();
const pollBoundlessSignIn = vi.fn();

vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    startBoundlessSignIn: (...args: unknown[]) => startBoundlessSignIn(...args),
    pollBoundlessSignIn: (...args: unknown[]) => pollBoundlessSignIn(...args),
  },
}));

const intent = { name: "My Boundless", ownership: "personal" as const, allAgents: false, agentIds: [] };
const start = {
  sessionToken: "sealed-1",
  userCode: "ABCD-EFGH",
  verificationUri: "https://accounts.boundless.example/device",
  authorizeUrl: "https://inference.boundless.network/authorize?user_code=ABCD-EFGH",
  interval: 5,
  expiresAt: "2026-12-15T18:00:00.000Z",
};

let root: Root;
let container: HTMLDivElement;
let tab: { opener: unknown; location: { href: string }; close: ReturnType<typeof vi.fn> };

function button(label: string) {
  return [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(label));
}

async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  tab = { opener: window, location: { href: "about:blank" }, close: vi.fn() };
  vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  startBoundlessSignIn.mockReset();
  pollBoundlessSignIn.mockReset();
});

describe("BoundlessSignIn", () => {
  it("opens Boundless, shows the code, polls one step at a time, then connects", async () => {
    const onConnected = vi.fn();
    startBoundlessSignIn.mockResolvedValue(start);
    pollBoundlessSignIn
      .mockResolvedValueOnce({ status: "pending", sessionToken: "sealed-2", interval: 10 })
      .mockResolvedValueOnce({ status: "connected", connectionId: "c1", grantId: "g1", method: "api_key" });
    act(() => root.render(<BoundlessSignIn companyId="co" intent={intent} onConnected={onConnected} />));
    act(() => button("Sign in with Boundless")!.click());
    await flush();
    expect(window.open).toHaveBeenCalledWith("about:blank", "_blank");
    expect(tab.location.href).toBe(start.authorizeUrl);
    expect(tab.opener).toBeNull();
    expect(container.textContent).toContain("ABCD-EFGH");
    expect(container.textContent).toContain("Boundless local setup");
    expect(button("Waiting for approval")?.disabled).toBe(true);
    expect(startBoundlessSignIn).toHaveBeenCalledWith("co", intent);

    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(pollBoundlessSignIn).toHaveBeenLastCalledWith("co", { ...intent, sessionToken: "sealed-1" });
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    expect(pollBoundlessSignIn).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(pollBoundlessSignIn).toHaveBeenLastCalledWith("co", { ...intent, sessionToken: "sealed-2" });
    expect(onConnected).toHaveBeenCalledWith({ status: "connected", connectionId: "c1", grantId: "g1", method: "api_key" }, intent);
  });

  it("keeps the access settings from when sign-in started, even if they change while waiting", async () => {
    const onConnected = vi.fn();
    startBoundlessSignIn.mockResolvedValue(start);
    pollBoundlessSignIn
      .mockResolvedValueOnce({ status: "pending", sessionToken: "sealed-2", interval: 5 })
      .mockResolvedValueOnce({ status: "connected", connectionId: "c1", grantId: "g1", method: "api_key" });
    act(() => root.render(<BoundlessSignIn companyId="co" intent={intent} onConnected={onConnected} />));
    act(() => button("Sign in with Boundless")!.click());
    await flush();
    const changed = { ...intent, ownership: "shared" as const, allAgents: true };
    act(() => root.render(<BoundlessSignIn companyId="co" intent={changed} onConnected={onConnected} />));
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(pollBoundlessSignIn).toHaveBeenCalledTimes(2);
    for (const [, body] of pollBoundlessSignIn.mock.calls) expect(body).toMatchObject({ ownership: "personal", allAgents: false });
    expect(onConnected).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "c1" }), intent);
  });

  it("shows a failure with the recovery link and lets the person retry", async () => {
    startBoundlessSignIn.mockResolvedValue(start);
    pollBoundlessSignIn.mockResolvedValue({ status: "failed", code: "recovery_required", message: "Revoke it in Boundless.", recoveryUrl: "https://inference.boundless.network/settings/api-keys" });
    act(() => root.render(<BoundlessSignIn companyId="co" intent={intent} onConnected={vi.fn()} />));
    act(() => button("Sign in with Boundless")!.click());
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(container.querySelector("[role=alert]")?.textContent).toContain("Revoke it in Boundless.");
    expect(container.querySelector<HTMLAnchorElement>("[role=alert] a")?.href).toBe("https://inference.boundless.network/settings/api-keys");
    expect(button("Retry sign-in")?.disabled).toBe(false);
  });

  it("closes the blank tab when sign-in cannot start, and stops polling when cancelled", async () => {
    startBoundlessSignIn.mockRejectedValueOnce(new Error("Boundless sign-in is unavailable right now."));
    act(() => root.render(<BoundlessSignIn companyId="co" intent={intent} onConnected={vi.fn()} />));
    act(() => button("Sign in with Boundless")!.click());
    await flush();
    expect(tab.close).toHaveBeenCalled();
    expect(container.querySelector("[role=alert]")).not.toBeNull();

    startBoundlessSignIn.mockResolvedValue(start);
    act(() => button("Retry sign-in")!.click());
    await flush();
    act(() => button("Cancel sign-in")!.click());
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(pollBoundlessSignIn).not.toHaveBeenCalled();
    expect(button("Sign in with Boundless")).toBeDefined();
  });

  it("reports a connection that the server saved after the person cancelled", async () => {
    const onConnected = vi.fn();
    let finishPoll: (value: unknown) => void = () => {};
    startBoundlessSignIn.mockResolvedValue(start);
    pollBoundlessSignIn.mockImplementationOnce(() => new Promise((resolve) => { finishPoll = resolve; }));
    act(() => root.render(<BoundlessSignIn companyId="co" intent={intent} onConnected={onConnected} />));
    act(() => button("Sign in with Boundless")!.click());
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(pollBoundlessSignIn).toHaveBeenCalledTimes(1);

    act(() => button("Cancel sign-in")!.click());
    expect(button("Cancelling")?.disabled).toBe(true);
    expect(button("Sign in with Boundless")).toBeUndefined();

    await act(async () => { finishPoll({ status: "connected", connectionId: "c1", grantId: "g1", method: "api_key" }); });
    expect(onConnected).toHaveBeenCalledWith({ status: "connected", connectionId: "c1", grantId: "g1", method: "api_key" }, intent);
  });

  it.each([
    ["ends without saving", (resolve: (value: unknown) => void) => resolve({ status: "pending", sessionToken: "sealed-2", interval: 5 })],
    ["fails", (_resolve: (value: unknown) => void, reject: (error: Error) => void) => reject(new Error("network"))],
  ])("returns to idle after cancel once an in-flight poll %s", async (_label, settle) => {
    let finishPoll: () => void = () => {};
    startBoundlessSignIn.mockResolvedValue(start);
    pollBoundlessSignIn.mockImplementationOnce(() => new Promise((resolve, reject) => { finishPoll = () => settle(resolve, reject); }));
    act(() => root.render(<BoundlessSignIn companyId="co" intent={intent} onConnected={vi.fn()} />));
    act(() => button("Sign in with Boundless")!.click());
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    act(() => button("Cancel sign-in")!.click());
    await act(async () => { finishPoll(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(pollBoundlessSignIn).toHaveBeenCalledTimes(1);
    expect(button("Sign in with Boundless")?.disabled).toBe(false);
  });
});
