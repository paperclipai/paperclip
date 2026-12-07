import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { describe, expect, it, vi } from "vitest";
import { createMeteredGatewayRun } from "./metered-run.js";
import { readVertexBilling } from "./vertex-accounting.js";

const key = "agent:main:paperclip:run:run-1";
const settings = () => readVertexBilling({ model: "gemini-3.8-flash", location: "eu", rateCards: [{
  version: "test", validFrom: "2026-01-01T00:00:00Z", validUntil: "2027-01-01T00:00:00Z",
  inputUsdPerMillion: "0.825", cachedInputUsdPerMillion: "0.0825", outputUsdPerMillion: "4.125", evidence: "Synthetic test card",
}] }, Date.parse("2026-12-07"))!;
const receipt = () => ({ event: "session.message", payload: { sessionKey: key, messageId: "m1", message: {
  role: "assistant", provider: "google-vertex", model: "gemini-3.8-flash", timestamp: Date.parse("2026-12-07"),
  __openclaw: { runId: "run-1" }, usage: { input: 80, cacheRead: 20, cacheWrite: 0, output: 15 },
} } });
const ended = { runId: "run-1", status: "timeout", endedAt: Date.parse("2026-12-07"), stopReason: "rpc" };

function fixture(options: { unconfirmed?: boolean; disconnected?: boolean; lostAck?: boolean; subscription?: boolean; captureFails?: boolean; staleConfig?: boolean; utilityEnabled?: boolean } = {}) {
  const controller = new AbortController();
  const events: string[] = [];
  let releaseWait: ((p: typeof ended) => void) | null = null;
  let abortRequested = false;
  const onProviderStopped = vi.fn(async () => { events.push("stopped"); });
  const onUsage = vi.fn(async () => {
    events.push("usage");
    if (options.captureFails) throw new Error("usage writer unavailable");
    // The host's existing budget evaluator stops execution through this signal.
    controller.abort(new Error("Budget threshold reached"));
  });
  const ctx = { runId: "run-1", signal: controller.signal, onProviderStopped, onUsage,
    onCancellationReady: vi.fn(async () => { events.push("ready"); }) } as unknown as AdapterExecutionContext;
  const calls: Array<{ method: string; params: unknown }> = [];
  let run!: ReturnType<typeof createMeteredGatewayRun>;
  const request = async <T>(method: string, params: unknown): Promise<T> => {
    calls.push({ method, params }); events.push(method);
    if (method === "config.get") return { valid: true, configRevisionHash: "active", appliedConfigHash: options.staleConfig ? "old" : "active",
      config: { tools: { deny: ["sessions_spawn", "sessions_send"] }, agents: { defaults: { utilityModel: options.utilityEnabled ? "google-vertex/gemini-3.8-flash" : "" } }, gateway: { controlUi: { sessionObserver: false } }, session: { notifyOnCreate: false } } } as T;
    if (method === "sessions.messages.subscribe") {
      if (options.subscription === false) throw new Error("unsupported subscription");
      return { subscribed: true, key } as T;
    }
    if (method === "agent") {
      if (options.disconnected) throw new Error("connection lost after dispatch");
      queueMicrotask(() => { run.event(receipt()); run.event(receipt()); });
      if (options.lostAck) return new Promise<T>(() => {});
      return { status: "accepted", runId: "run-1" } as T;
    }
    if (method === "chat.abort") {
      abortRequested = true;
      if (options.disconnected) throw new Error("gateway unreachable");
      if (!options.unconfirmed) releaseWait?.(ended);
      return { aborted: true, runIds: ["run-1"] } as T;
    }
    if (method === "agent.wait") {
      if (options.unconfirmed) return { status: "timeout", runId: "run-1" } as T;
      if (abortRequested) return ended as T;
      return new Promise<T>(resolve => { releaseWait = p => resolve(p as T); });
    }
    throw new Error(method);
  };
  run = createMeteredGatewayRun({ ctx, client: { request }, settings: settings(), sessionKey: key,
    agentParams: { idempotencyKey: ctx.runId, sessionKey: key }, requestTimeoutMs: 100, waitTimeoutMs: 500,
    onDispatch: () => { events.push("dispatch"); } });
  return { run, ctx, calls, events, controller, onProviderStopped, onUsage };
}

describe("metered OpenClaw cancellation", () => {
  it.each([{ staleConfig: true }, { utilityEnabled: true }])("rejects unsafe or unapplied gateway configuration before dispatch: %s", async options => {
    const f = fixture(options);
    expect(await f.run.execute()).toMatchObject({ exitCode: 1, usageComplete: false });
    expect(f.calls.some(c => c.method === "agent")).toBe(false);
    expect(f.onProviderStopped).not.toHaveBeenCalled();
  });
  it("captures live spend, aborts only that run, waits for proof and settles once", async () => {
    const f = fixture();
    const result = await f.run.execute();
    expect(result).toMatchObject({ exitCode: 1, signal: "SIGTERM", billingType: "api", usageComplete: true,
      costUsdExact: "0.000129525", costStatus: "estimated", resultJson: { providerStopped: true } });
    expect(f.calls.filter(c => c.method === "chat.abort")).toEqual([{ method: "chat.abort", params: { sessionKey: key, runId: "run-1" } }]);
    expect(f.events.indexOf("ready")).toBeLessThan(f.events.indexOf("dispatch"));
    expect(f.events.indexOf("usage")).toBeLessThan(f.events.indexOf("chat.abort"));
    expect(f.onProviderStopped).toHaveBeenCalledOnce();
    expect(f.onUsage).toHaveBeenCalledTimes(2);
  });

  it("can cancel before the agent acknowledgement arrives", async () => {
    const f = fixture({ lostAck: true });
    expect(await f.run.execute()).toMatchObject({ signal: "SIGTERM", resultJson: { providerStopped: true } });
    expect(f.onProviderStopped).toHaveBeenCalledOnce();
  });

  it("does not claim stop from an abort acknowledgement or a wait timeout", async () => {
    const f = fixture({ unconfirmed: true });
    expect(await f.run.execute()).toMatchObject({ exitCode: 1, errorCode: "openclaw_gateway_stop_unconfirmed", usageComplete: false });
    expect(f.onProviderStopped).not.toHaveBeenCalled();
  });

  it("keeps an unreachable remote run unconfirmed and does not dispatch it again", async () => {
    const f = fixture({ disconnected: true });
    expect(await f.run.execute()).toMatchObject({ errorCode: "openclaw_gateway_stop_unconfirmed", usageComplete: false });
    expect(f.calls.filter(c => c.method === "agent")).toHaveLength(1);
    expect(f.onProviderStopped).not.toHaveBeenCalled();
  });

  it("fails before paid work if message subscriptions are unsupported or already cancelled", async () => {
    for (const f of [fixture({ subscription: false }), fixture()]) {
      if (f.calls.length === 0) f.controller.abort();
      expect((await f.run.execute()).exitCode).toBe(1);
      expect(f.calls.some(c => c.method === "agent")).toBe(false);
    }
  });

  it("stops on receipt persistence failure and never reports complete free usage", async () => {
    const f = fixture({ captureFails: true });
    expect(await f.run.execute()).toMatchObject({ exitCode: 1, errorCode: "openclaw_gateway_accounting_failed",
      usageComplete: false, costUsdExact: "0.000129525" });
    expect(f.calls.some(c => c.method === "chat.abort")).toBe(true);
  });
});
