import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { createVertexAccounting, readVertexBilling } from "./vertex-accounting.js";

type Payload = Record<string, unknown>;
type Gateway = { request<T>(method: string, params: unknown, options: { timeoutMs: number }): Promise<T> };
const object = (v: unknown): Payload | null => v && typeof v === "object" && !Array.isArray(v) ? v as Payload : null;
const terminal = (p: Payload | null, ids: Set<string>) => p && typeof p.runId === "string" && ids.has(p.runId)
  && typeof p.endedAt === "number" && Number.isFinite(p.endedAt) && p.endedAt > 0
  && ["ok", "error", "timeout"].includes(String(p.status));

/** Metered mode uses a new session and commits only run-owned message usage.
 * Cancellation requests one exact run and waits for its terminal observation.
 * No polling or model invocation is used to measure usage or stop execution. */
export function createMeteredGatewayRun(input: {
  ctx: AdapterExecutionContext;
  client: Gateway;
  settings: NonNullable<ReturnType<typeof readVertexBilling>>;
  sessionKey: string;
  agentParams: Payload;
  requestTimeoutMs: number;
  waitTimeoutMs: number;
  onDispatch: () => void;
}) {
  const { ctx, client } = input;
  const ids = new Set([ctx.runId]);
  let runId = ctx.runId, dispatched = false, stopped = false;
  let stopping: Promise<Payload> | null = null;
  let resolveStop!: (p: Payload) => void;
  const stopResult = new Promise<Payload>(resolve => { resolveStop = resolve; });
  const stopTimeoutMs = 10_000;
  const confirmStopped = async (p: Payload | null) => {
    if (!terminal(p, ids)) throw new Error("Gateway did not confirm that the selected run ended");
    if (!stopped) { stopped = true; await ctx.onProviderStopped?.(); }
  };
  const stop = () => {
    if (!dispatched || stopped || stopping) return stopping;
    stopping = (async () => {
      try {
        // An acknowledgement alone is not proof that provider work has stopped.
        await client.request("chat.abort", { sessionKey: input.sessionKey, runId }, { timeoutMs: stopTimeoutMs });
        const p = await client.request<Payload>("agent.wait", { runId, timeoutMs: stopTimeoutMs }, { timeoutMs: stopTimeoutMs + 1000 });
        await confirmStopped(p);
        return p;
      } catch {
        return { status: "error", stopUnconfirmed: true };
      }
    })();
    void stopping.then(resolveStop);
    return stopping;
  };
  const accounting = createVertexAccounting({ settings: input.settings, sessionKey: input.sessionKey,
    runId: ctx.runId, trackedRunIds: ids, onUsage: ctx.onUsage!, onFailure: () => { void stop(); } });
  const abort = () => { void stop(); };
  async function result(base: AdapterExecutionResult, ended: boolean) {
    let receipt;
    try { receipt = await accounting.finish(ended); }
    catch {
      receipt = await accounting.partial();
      base = { ...base, exitCode: 1, errorCode: "openclaw_gateway_accounting_failed",
        errorMessage: "OpenClaw usage capture failed; do not treat missing usage as free" };
    }
    const { complete, attemptId: _attempt, ...usage } = receipt;
    if (ended && !complete && base.exitCode === 0) {
      base = { ...base, exitCode: 1, errorCode: "openclaw_gateway_usage_incomplete",
        errorMessage: "Gateway ended without complete metered usage" };
    }
    return { ...base, ...usage, usageComplete: complete };
  }
  return {
    event(frame: { event: string; payload?: unknown }) { accounting.event(frame); },
    async execute(): Promise<AdapterExecutionResult> {
      let payload: Payload | null = null;
      try {
        // A message subscriber can start OpenClaw's utility observer. These
        // independent completions have no run-owned receipt or stop boundary.
        // Read configuration once, without retaining or logging its contents.
        const snapshot = await client.request<Payload>("config.get", {}, { timeoutMs: input.requestTimeoutMs });
        if (snapshot.valid !== true || typeof snapshot.configRevisionHash !== "string"
          || !snapshot.configRevisionHash || snapshot.appliedConfigHash !== snapshot.configRevisionHash) {
          throw new Error("Apply the gateway configuration before starting metered work; runtime revision is not confirmed");
        }
        const config = object(snapshot.config);
        const defaults = object(object(config?.agents)?.defaults);
        const deniedTools = object(config?.tools)?.deny;
        const entryId = typeof input.agentParams.agentId === "string" ? input.agentParams.agentId
          : /^agent:([^:]+):/.exec(input.sessionKey)?.[1];
        if (!entryId) throw new Error("Metered mode requires an explicit gateway agentId");
        const entry = entryId ? object(object(object(config?.agents)?.entries)?.[entryId]) : null;
        if (object(object(config?.gateway)?.controlUi)?.sessionObserver !== false
          || object(config?.session)?.notifyOnCreate !== false
          || (entry?.utilityModel ?? defaults?.utilityModel) !== ""
          || !Array.isArray(deniedTools) || !["sessions_spawn", "sessions_send"].every(tool => deniedTools.includes(tool))) {
          throw new Error("Metered mode requires utilityModel='', observers/Home notices off, and sessions_spawn/sessions_send denied");
        }
        // Subscribe before dispatch. Unsupported gateways fail before paid work.
        const sub = await client.request<Payload>("sessions.messages.subscribe", { key: input.sessionKey }, { timeoutMs: input.requestTimeoutMs });
        if (sub.subscribed !== true || sub.key !== input.sessionKey) throw new Error("Gateway did not confirm the accounting subscription");
        ctx.signal?.addEventListener("abort", abort, { once: true });
        await ctx.onCancellationReady?.();
        if (ctx.signal?.aborted) return { exitCode: 1, signal: "SIGTERM", timedOut: false,
          errorCode: "openclaw_gateway_cancelled", errorMessage: "Run cancelled before gateway dispatch" };
        input.onDispatch();
        if (ctx.signal?.aborted) return { exitCode: 1, signal: "SIGTERM", timedOut: false,
          errorCode: "openclaw_gateway_cancelled", errorMessage: "Run cancelled at the dispatch boundary" };
        dispatched = true;
        const accepted = await Promise.race([
          client.request<Payload>("agent", input.agentParams, { timeoutMs: input.requestTimeoutMs }), stopResult,
        ]);
        if (typeof accepted.runId === "string") { runId = accepted.runId; ids.add(runId); }
        if (ctx.signal?.aborted) void stop();
        payload = accepted.status === "ok" ? accepted : await Promise.race([
          client.request<Payload>("agent.wait", { runId, timeoutMs: input.waitTimeoutMs }, { timeoutMs: input.waitTimeoutMs + input.requestTimeoutMs }),
          stopResult,
        ]);
        if (!terminal(payload, ids)) {
          const end = await stop();
          if (!end || end.stopUnconfirmed) throw new Error("Provider stop unconfirmed");
          payload = end;
        }
        await confirmStopped(payload);
        // Event frames before the terminal response have already been projected
        // into the accounting queue. Drain that queue before final settlement.
        return await result({ exitCode: payload.status === "ok" && !ctx.signal?.aborted ? 0 : 1,
          signal: ctx.signal?.aborted ? "SIGTERM" : null,
          timedOut: payload.status === "timeout" && !ctx.signal?.aborted,
          ...(ctx.signal?.aborted ? { errorCode: "openclaw_gateway_cancelled", errorMessage: "OpenClaw run cancelled" }
            : payload.status !== "ok" ? { errorCode: "openclaw_gateway_run_failed", errorMessage: "OpenClaw run ended without success" } : {}),
          summary: typeof object(payload.terminalReply)?.text === "string" ? object(payload.terminalReply)!.text as string : null,
          resultJson: { runId, providerStopped: stopped },
        }, true);
      } catch (error) {
        const end = dispatched && !stopped ? await stop() : null;
        if (end && !end.stopUnconfirmed) payload = end;
        return await result({ exitCode: 1, signal: ctx.signal?.aborted ? "SIGTERM" : null, timedOut: false,
          errorCode: dispatched && !stopped ? "openclaw_gateway_stop_unconfirmed" : "openclaw_gateway_metered_run_failed",
          errorMessage: error instanceof Error ? error.message : "OpenClaw metered execution failed",
          errorMeta: { providerStopped: stopped, providerWorkStarted: dispatched },
          resultJson: { runId, providerStopped: stopped },
        }, stopped);
      } finally {
        ctx.signal?.removeEventListener("abort", abort);
      }
    },
  };
}
