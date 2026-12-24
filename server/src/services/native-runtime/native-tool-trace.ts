import { AsyncLocalStorage } from "node:async_hooks";
import type { NativeRunSpanScope, NativeRunTrace } from "./native-run-trace.js";

/**
 * Timed phases inside `tool.execute`. `authorize` is run/actor/scope binding,
 * `receipt` is durable idempotency-receipt persistence, and `handler` is the
 * remaining tool body. Phase totals are exclusive: a nested phase is charged
 * to itself, never to its enclosing phase.
 *
 * Totals are wall time, not summed per-frame time. A call that runs phases
 * concurrently (for example `run_paperclip_script` dispatching nested tools in
 * parallel) charges each instant once, so `authorizeMs + receiptMs` never
 * exceeds the call's duration. When an `authorize` and a `receipt` frame are
 * both innermost at the same instant, the instant is charged to `receipt`.
 */
export type NativeToolPhase = "authorize" | "receipt" | "handler";

interface ToolPhaseState {
  trace: NativeRunTrace;
  executeScope: NativeRunSpanScope;
  operation: string;
  now: () => number;
  totals: Record<NativeToolPhase, number>;
  phaseSpans: number;
  /** Frames per phase that are open and not inside an open nested phase. */
  innermost: Record<NativeToolPhase, number>;
  markMs: number;
}

interface ToolPhaseFrame {
  state: ToolPhaseState;
  phase: NativeToolPhase | null;
  /** Open nested phase frames started from this frame. */
  openChildren: number;
  parent: ToolPhaseFrame | null;
  closed: boolean;
}

/** Charge the wall time since the last change to the phase innermost at that time. */
function advancePhaseClock(state: ToolPhaseState, atMs: number) {
  const elapsed = Math.max(0, atMs - state.markMs);
  state.markMs = Math.max(state.markMs, atMs);
  if (elapsed === 0) return;
  if (state.innermost.receipt > 0) state.totals.receipt += elapsed;
  else if (state.innermost.authorize > 0) state.totals.authorize += elapsed;
  else if (state.innermost.handler > 0) state.totals.handler += elapsed;
}

function adjustInnermost(state: ToolPhaseState, frame: ToolPhaseFrame | null, delta: 1 | -1) {
  if (frame?.phase) state.innermost[frame.phase] += delta;
}

// Each tool call bounds its OpenTelemetry phase spans; totals always accumulate.
const MAX_PHASE_SPANS_PER_CALL = 32;
const phaseStorage = new AsyncLocalStorage<ToolPhaseFrame>();

/**
 * Time one phase of the current `tool.execute`. Outside a traced tool call
 * (recovery, background work, tests) it is a passthrough. Phase spans are
 * OpenTelemetry-only children of `tool.execute`; the run log keeps one
 * `tool.execute` row carrying the phase totals so `heartbeat_run_events`
 * does not grow per phase.
 */
export async function measureToolPhase<T>(phase: NativeToolPhase, work: () => Promise<T>): Promise<T> {
  const parent = phaseStorage.getStore();
  if (!parent || parent.phase === phase) return work();
  const { state } = parent;
  const startedAtMs = state.now();
  let scope: NativeRunSpanScope | undefined;
  if (state.phaseSpans < MAX_PHASE_SPANS_PER_CALL) {
    state.phaseSpans += 1;
    try {
      // Started inside the tool.execute scope so the real OTel parent is that call,
      // not whichever tool.execute last started on a concurrent turn.
      scope = state.trace.run(state.executeScope, () => state.trace.start(`tool.${phase}`, {
        startedAtMs, persistRunLog: false, attributes: { operation: state.operation },
      }));
    } catch {
      scope = undefined;
    }
  }
  const frame: ToolPhaseFrame = { state, phase, openChildren: 0, parent, closed: false };
  advancePhaseClock(state, startedAtMs);
  // The parent stops being innermost while its first open child runs. A closed
  // parent (a detached phase started after it ended) is already not innermost.
  if (parent.openChildren++ === 0 && !parent.closed) adjustInnermost(state, parent, -1);
  state.innermost[phase] += 1;
  let outcome: "ok" | "failed" = "ok";
  try {
    return await phaseStorage.run(frame, () => (scope ? state.trace.run(scope, work) : work()));
  } catch (error) {
    outcome = "failed";
    throw error;
  } finally {
    const endedAtMs = state.now();
    advancePhaseClock(state, endedAtMs);
    // A frame with still-open children (abandoned concurrent work) is not innermost.
    if (frame.openChildren === 0) state.innermost[phase] -= 1;
    frame.closed = true;
    if (--parent.openChildren === 0 && !parent.closed) adjustInnermost(state, parent, 1);
    if (scope) {
      try { await state.trace.end(scope, { endedAtMs, outcome }); } catch { /* Diagnostics never change tool control flow. */ }
    }
  }
}

export interface SlowToolLogger {
  warn(details: Record<string, unknown>, message: string): void;
}

export const DEFAULT_SLOW_TOOL_MS = 1_000;

/** Tools report many failures as data (`{ outcome: "failed" }` or MCP `isError`), not as a thrown error. */
function isReturnedToolFailure(result: unknown): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const value = result as { outcome?: unknown; isError?: unknown };
  return value.outcome === "failed" || value.isError === true;
}

/** `PAPERCLIP_SLOW_TOOL_MS`: a positive threshold in ms, `0` disables, anything else uses the default. */
export function resolveSlowToolThresholdMs(value: string | undefined = process.env.PAPERCLIP_SLOW_TOOL_MS): number {
  const text = value?.trim();
  if (!text) return DEFAULT_SLOW_TOOL_MS;
  const parsed = Number(text);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_SLOW_TOOL_MS;
}

export interface NativeToolTraceOptions {
  /** The owning tool authority's closed operation vocabulary (`nativeToolTelemetryOperation`). */
  classifyOperation: (tool: unknown) => string;
  runId?: string;
  companyId?: string;
  slowToolMs?: number;
  logger?: SlowToolLogger;
}

/** Provider stream IDs and MCP request IDs are separate namespaces. Never join by name or order. */
export function createNativeToolTrace(trace: NativeRunTrace, now: () => number, options: NativeToolTraceOptions) {
  const operation = options.classifyOperation;
  const slowToolMs = options.slowToolMs ?? resolveSlowToolThresholdMs();
  let firstCompletion = false;
  const announced = new Map<string, { startedAtMs: number; lastInputAtMs?: number; operation: string }>();
  return {
    observe(event: { eventType: string; emittedAt: string; payload: unknown }): void | Promise<void> {
      if (["turn.started", "turn.completed", "turn.failed", "turn.cancelled"].includes(event.eventType)) {
        announced.clear();
        firstCompletion = false;
        return;
      }
      if (!event.eventType.startsWith("tool.execution.")) return;
      const payload = event.payload as { executionId?: unknown; name?: unknown; inputUpdated?: unknown } | null;
      const id = payload?.executionId;
      const time = Date.parse(event.emittedAt);
      if (typeof id !== "string" || !id || !Number.isFinite(time)) return;
      if (event.eventType === "tool.execution.started") {
        if (announced.has(id)) return;
        if (announced.size >= 512) announced.delete(announced.keys().next().value!);
        announced.set(id, { startedAtMs: time, operation: operation(payload?.name) });
        if (!firstCompletion && typeof payload?.name === "string" && /^(?:mcp__paperclip__)?paperclip_(?:finish|block)$/.test(payload.name)) {
          firstCompletion = true;
          return trace.record({name:"completion.request.first",parentName:"agent.turn",startedAtMs:time,endedAtMs:time});
        }
        return;
      }
      const pending = announced.get(id);
      if (!pending) return;
      if (payload?.inputUpdated === true && time >= pending.startedAtMs) {
        pending.lastInputAtMs = Math.max(pending.lastInputAtMs ?? pending.startedAtMs, time);
      }
      if (event.eventType !== "tool.execution.completed") return;
      announced.delete(id);
      if (pending.lastInputAtMs === undefined) return;
      // Measures observed argument streaming, not an inferred execution-start boundary.
      return trace.record({
        name: "tool.request.input_stream", parentName: "agent.turn",
        startedAtMs: pending.startedAtMs, endedAtMs: pending.lastInputAtMs,
        attributes: { operation: pending.operation },
      });
    },
    /** `operation` is a pre-classified closed name from the authority (for example `assigned_mcp_tool`). */
    async execute<T>(call: { callId: string; tool: string; operation?: string }, work: () => Promise<T>): Promise<T> {
      const op = call.operation ?? operation(call.tool);
      const startedAtMs = now();
      const scope = trace.start("tool.execute", {
        parentName: "agent.turn", startedAtMs, attributes: { operation: op },
      });
      const state: ToolPhaseState = {
        trace, executeScope: scope, operation: op, now,
        totals: { authorize: 0, receipt: 0, handler: 0 }, phaseSpans: 0,
        innermost: { authorize: 0, receipt: 0, handler: 0 }, markMs: startedAtMs,
      };
      const root: ToolPhaseFrame = { state, phase: null, openChildren: 0, parent: null, closed: false };
      let outcome: "ok" | "failed" = "ok";
      try {
        const result = await trace.run(scope, () => phaseStorage.run(root, work));
        if (isReturnedToolFailure(result)) outcome = "failed";
        return result;
      } catch (error) {
        outcome = "failed";
        throw error;
      } finally {
        const endedAtMs = now();
        const durationMs = Math.max(0, endedAtMs - startedAtMs);
        advancePhaseClock(state, endedAtMs);
        const authorizeMs = state.totals.authorize, receiptMs = state.totals.receipt;
        const handlerMs = Math.max(0, durationMs - authorizeMs - receiptMs);
        await trace.end(scope, { endedAtMs, outcome, attributes: { authorizeMs, receiptMs, handlerMs } });
        if (slowToolMs > 0 && durationMs >= slowToolMs && options.logger) {
          try {
            // Closed fields only: never tool names outside the vocabulary, arguments, results or errors.
            options.logger.warn({
              runId: options.runId, companyId: options.companyId, operation: op, durationMs, outcome,
              thresholdMs: slowToolMs, phases: { authorizeMs, handlerMs, receiptMs },
            }, "slow native tool call");
          } catch { /* Logging never changes tool control flow. */ }
        }
      }
    },
  };
}
export type NativeToolTrace = ReturnType<typeof createNativeToolTrace>;
