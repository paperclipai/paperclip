import { randomBytes } from "node:crypto";
import type { PrpEvent } from "../../protocol/replay-contract.js";
import { redactObservabilityDiagnostic } from "../agent-observability.js";
import type { OpenCodeToolStop } from "./stopped-tool-result.js";

type Attributes = Record<string, string | number | boolean>;
interface Span {
  id: string; name: string; start: number; end: number; failed: boolean; attributes: Attributes;
  settled?: boolean;
  cancelled?: boolean;
}
interface Turn {
  runId: string; turnId: string; traceId: string; root: Span;
  tools: Map<string, Span>; usage: Map<string, Span>; stopReceipts: Set<string>; truncated: boolean;
  receipt?: { span: Span; overflow: boolean } | { untimedOutput: string | undefined };
}
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const id = () => randomBytes(8).toString("hex");
const maxRows = 64;
const maxTextBytes = 8192;
const attributes = (values: Attributes) => Object.entries(values).map(([key, value]) => ({ key, value:
  typeof value === "string" ? { stringValue: value } : typeof value === "boolean" ? { boolValue: value } : { doubleValue: value } }));
function pairs(value: string | undefined): Record<string, string> {
  return Object.fromEntries((value ?? "").split(",").filter(Boolean).map(entry => {
    const index = entry.indexOf("=");
    if (index < 1) throw new Error("invalid_configuration");
    return [entry.slice(0, index), decodeURIComponent(entry.slice(index + 1))];
  }));
}

// Only report a known leading word. Never interpret shell syntax or copy arbitrary tokens.
const bashCommands = [
  "bash", "cat", "cd", "cp", "curl", "echo", "find", "git", "grep", "head", "ls", "mkdir",
  "mv", "node", "npm", "pnpm", "printf", "pwd", "python", "python3", "rg", "rm", "sed", "sh", "tail",
] as const;

export interface OpenCodeObservationOptions {
  toolStop?: OpenCodeToolStop;
  toolStartedAt?: string;
  bashInput?: { command: typeof bashCommands[number] | "other"; hasArguments: boolean };
}

export function bashDiagnostics(part: Record<string, unknown>): OpenCodeObservationOptions["bashInput"] {
  const command = record(record(part.state).input).command;
  if (typeof command !== "string") return;
  const source = command.trim();
  if (!source) return;
  const [word] = source.split(/\s+/, 1);
  return { command: bashCommands.find(name => name === word) ?? "other", hasArguments: word !== source };
}

function argumentDiagnostics(value: unknown): string {
  const type = (entry: unknown) => entry === null ? "null" : Array.isArray(entry) ? "array" : typeof entry;
  const fields = record(value);
  return JSON.stringify({
    schema: "paperclip.opencode.tool-diagnostics.v1", method: "tools/call",
    argumentType: type(value),
    fields: Object.fromEntries([
      "name", "arguments", "schema", "reportedWorkDisposition", "summary",
      "completionClaim", "verification", "evidence", "artifacts", "continuation", "blocker",
    ].filter(key => Object.hasOwn(fields, key)).map(key => [key, type(fields[key])])),
  });
}

function isConfirmedReceipt(value: unknown): boolean {
  const result = record(value);
  if (result.type !== "inputText") return result.paperclipRetainToolReceipt === true;
  if (typeof result.text !== "string" || Buffer.byteLength(result.text) > 64 * 1024 ||
    !result.text.includes('"paperclipRetainToolReceipt"')) return false;
  try { return record(JSON.parse(result.text)).paperclipRetainToolReceipt === true; }
  catch { return false; }
}
function outputText(value: unknown): string {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value) ?? ""; } catch { return ""; }
}

function redactOutputTokenFields(text: string): string {
  // A broker capability can rotate independently of the launch's known secrets.
  // Match JSON in diagnostic text, including serialized strings and clipped values.
  return text
    .replace(/(\\"token\\"\s*:\s*\\")(?:\\\\\\\\|\\\\\\"|\\\\[^\r\n]|[^\\\"\r\n])+/gi, "$1[REDACTED]")
    .replace(/("token"\s*:\s*")(?:\\[^\r\n]|[^"\\\r\n])+/gi, "$1[REDACTED]");
}

function requestText(value: unknown): { text: string; omittedHistory: boolean } {
  const fallback = { text: typeof value === "string" ? value : "", omittedHistory: false };
  let envelope: Record<string, unknown>;
  try { envelope = record(JSON.parse(fallback.text)); } catch { return fallback; }
  if (envelope.schema === "paperclip.native-continuation.v1" && typeof envelope.events === "string") {
    const steered = Array.isArray(envelope.steeredMessages) ? envelope.steeredMessages.filter((text): text is string => typeof text === "string") : [];
    return { text: [...steered, envelope.events].join("\n\n"), omittedHistory: false };
  }
  if (!["paperclip.native-model-envelope.v1", "paperclip.native-model-envelope.v2", "paperclip.native-model-envelope.v3"].includes(String(envelope.schema))) return fallback;
  const task = record(envelope.task);
  if (typeof task.prompt !== "string") return fallback;
  let prompt = task.prompt, omittedHistory = false;
  if (prompt.startsWith("## Fresh session handoff\n")) {
    const boundary = prompt.indexOf("\n\n");
    if (boundary !== -1) {
      const history = prompt.slice(0, boundary);
      try {
        const packet = record(JSON.parse(history.slice(history.lastIndexOf("\n") + 1)));
        if (packet.schema === "paperclip.native-session-handoff.v1" && Array.isArray(packet.entries)) {
          prompt = prompt.slice(boundary + 2);
          omittedHistory = true;
        }
      } catch {}
    }
  }
  const identity = [task.identifier, task.title].filter((text): text is string => typeof text === "string").join(" — ");
  return { text: [identity, prompt].filter(Boolean).join("\n\n"), omittedHistory };
}

/** A controller opt-in, not OpenCode's raw OTLP. Projected PRP events never include reasoning or raw provider payloads. */
export function createOpenCodeCompanyObservability(input: {
  environment: NodeJS.ProcessEnv | undefined; model: string; sensitiveValues: readonly string[];
  managedToolNames?: readonly string[];
  fetch?: typeof globalThis.fetch; onDiagnostic?: (message: string) => void;
}) {
  const env = input.environment;
  if (env?.PAPERCLIP_OBSERVABILITY_OPENCODE !== "1") return undefined;
  const diagnostic = (reason: string) => input.onDiagnostic?.(`Company observability export unavailable (${reason}).`);
  let endpoint: string, headers: Record<string, string>, resource: Attributes;
  try {
    const url = new URL(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? "");
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) throw new Error();
    endpoint = url.href;
    headers = pairs(env.OTEL_EXPORTER_OTLP_TRACES_HEADERS);
    const supplied = pairs(env.OTEL_RESOURCE_ATTRIBUTES);
    resource = { "service.name": "paperclip-opencode", ...Object.fromEntries(
      ["paperclip.company.id", "paperclip.agent.id", "paperclip.observability.revision"]
        .filter(key => supplied[key]).map(key => [key, supplied[key]])) };
  } catch { diagnostic("configuration_invalid"); return undefined; }
  const managedTools = new Set(["paperclip_finish", "paperclip_block", ...(input.managedToolNames ?? [])]
    .flatMap(name => [name, `paperclip_${name}`]));
  const capture = (key: string) => env[key] === "1";
  const clean = (value: unknown, limit = maxTextBytes): string => {
    if (typeof value !== "string") return "";
    let text = redactObservabilityDiagnostic(value, env);
    for (const secret of input.sensitiveValues.filter(Boolean).sort((a, b) => b.length - a.length)) text = text.replaceAll(secret, "[REDACTED]");
    const bytes = Buffer.from(text);
    if (bytes.length > limit && current) current.truncated = true;
    let end = Math.min(bytes.length, limit);
    while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    return bytes.subarray(0, end).toString("utf8");
  };
  const cleanOutput = (value: unknown): string => clean(typeof value === "string" ? redactOutputTokenFields(value) : value);
  const pending = new Set<Promise<void>>();
  let current: Turn | undefined;
  let closed = false;
  const makeSpan = (name: string, time: number, values: Attributes): Span => ({ id: id(), name, start: time, end: time, failed: false, attributes: values });
  const finish = (failed: boolean, time: number) => {
    const turn = current;
    current = undefined;
    if (!turn) return;
    turn.root.end = Math.max(turn.root.start, time);
    turn.root.failed = failed;
    turn.root.attributes["paperclip.observability.truncated"] = turn.truncated;
    const tools = [...turn.tools.values()];
    if (turn.receipt && "untimedOutput" in turn.receipt) {
      turn.root.attributes["paperclip.tool.untimed_receipt"] = true;
      if (turn.receipt.untimedOutput !== undefined) {
        turn.root.attributes["paperclip.tool.untimed_receipt.output"] = turn.receipt.untimedOutput;
      }
    } else if (turn.receipt?.overflow) tools[maxRows - 1] = turn.receipt.span;
    const spans = [turn.root, ...tools, ...turn.usage.values()].map(span => ({
      traceId: turn.traceId, spanId: span.id, ...(span !== turn.root ? { parentSpanId: turn.root.id } : {}),
      name: span.name, kind: 0, startTimeUnixNano: String(BigInt(Math.trunc(span.start)) * 1_000_000n),
      endTimeUnixNano: String(BigInt(Math.trunc(Math.max(span.start, span.end))) * 1_000_000n),
      status: { code: span.cancelled ? 0 : span.failed ? 2 : 1 }, attributes: attributes({ ...resource, ...span.attributes,
        ...(span.cancelled ? { "paperclip.tool.outcome": "cancelled" } : {}),
        "paperclip.run.id": turn.runId, "paperclip.turn.id": turn.turnId }),
    }));
    // One bounded request per terminal turn, no idle worker, retries or durable secret-bearing queue.
    if (pending.size >= 4) { diagnostic("export_busy"); return; }
    const body = JSON.stringify({ resourceSpans: [{ resource: { attributes: attributes(resource) },
      scopeSpans: [{ scope: { name: "paperclip.opencode", version: "1" }, spans }] }] });
    if (Buffer.byteLength(body) > 1_048_576) { diagnostic("export_too_large"); return; }
    const job = (async () => {
      try {
        const response = await (input.fetch ?? globalThis.fetch)(endpoint, {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(3000),
          headers: { ...headers, "content-type": "application/json", accept: "application/json" }, body,
        });
        const reader = response.body?.getReader();
        try {
          if (!response.ok) throw new Error("receiver_rejected");
          const chunks: Uint8Array[] = []; let size = 0;
          while (reader) {
            const next = await reader.read(); if (next.done) break;
            size += next.value.length; if (size > 65536) throw new Error("invalid_response");
            chunks.push(next.value);
          }
          if (size) {
            const decoded: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) throw new Error("invalid_response");
            const partial = record(decoded).partialSuccess;
            if (partial !== undefined && (!partial || typeof partial !== "object" || Array.isArray(partial))) throw new Error("invalid_response");
            const rejected = record(partial).rejectedSpans ?? 0;
            if (!/^\d+$/.test(String(rejected)) || Number(rejected) !== 0) throw new Error("partial_rejection");
          }
        } finally { await reader?.cancel().catch(() => {}); }
      } catch { diagnostic("export_failed"); }
    })();
    pending.add(job);
    void job.finally(() => pending.delete(job));
  };
  return {
    observe(event: PrpEvent, { toolStop: stop, toolStartedAt, bashInput }: OpenCodeObservationOptions = {}) {
      if (closed) return;
      const time = Date.parse(event.emittedAt);
      if (!Number.isFinite(time)) return;
      if (event.eventType === "turn.submitted" && event.turnId) {
        if (current) finish(true, time);
        current = { runId: event.runId, turnId: event.turnId, traceId: randomBytes(16).toString("hex"),
          root: makeSpan("paperclip.opencode.turn", time, { "gen_ai.operation.name": "invoke_agent", "gen_ai.request.model": input.model }),
          tools: new Map(), usage: new Map(), stopReceipts: new Set(), truncated: false };
        if (capture("OTEL_LOG_USER_PROMPTS")) {
          const request = requestText(record(event.payload).text);
          current.root.attributes["braintrust.input"] = clean(request.text);
          current.truncated ||= request.omittedHistory;
          current.root.attributes["paperclip.observability.input.events"] = `/api/heartbeat-runs/${encodeURIComponent(event.runId)}/events`;
        }
      }
      const turn = current;
      if (!turn || event.runId !== turn.runId || event.turnId !== turn.turnId) return;
      const payload = record(event.payload);
      if (event.eventType === "item.completed" && payload.kind === "agentMessage" && capture("OTEL_LOG_ASSISTANT_RESPONSES")) {
        turn.root.attributes["braintrust.output"] = cleanOutput(payload.text);
      }
      const dynamic = payload.kind === "dynamicToolCall" && ["item.started", "item.completed"].includes(event.eventType);
      const item = record(payload.item);
      const canonicalTool = event.eventType.startsWith("tool.execution.");
      const delegation = event.eventType.startsWith("delegation.");
      const delegationChild = delegation && Array.isArray(payload.children) ? record(payload.children[0]) : {};
      if ((dynamic || canonicalTool || delegation) && event.itemId && capture("OTEL_LOG_TOOL_DETAILS")) {
        if (dynamic && stop?.source === "dispatch" && stop.receipt && turn.stopReceipts.size < maxRows)
          turn.stopReceipts.add(stop.receipt);
        const key = `${dynamic ? "dispatch" : "native"}:${event.itemId}`;
        let span = turn.tools.get(key);
        const confirmedReceipt = dynamic && event.eventType === "item.completed" && stop?.source !== "dispatch" &&
          item.name === "paperclip_call_assigned_tool" && item.is_error !== true && isConfirmedReceipt(item.result);
        if (!span) {
          const atCapacity = turn.tools.size >= maxRows;
          if (!atCapacity || (confirmedReceipt && !turn.receipt)) {
            const start = confirmedReceipt ? Date.parse(toolStartedAt ?? "") : time;
            if (confirmedReceipt && !(start >= turn.root.start && start <= time)) {
              turn.receipt = { untimedOutput: capture("OTEL_LOG_TOOL_CONTENT") ? cleanOutput(outputText(item.result)) : undefined };
              turn.truncated ||= atCapacity;
              return;
            }
            const name = clean(dynamic ? item.name : delegation ? "task" : payload.name, 128);
            span = makeSpan(`${!dynamic && !delegation && managedTools.has(String(payload.name)) ? "opencode tool" : "tool"} ${name || "execution"}`, start, {
              "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name,
              "paperclip.tool.source": dynamic ? "dispatch" : "provider" });
            if (atCapacity) {
              // Keep one confirmed receipt for the final slot. Earlier tool
              // activity stays in the collector and ordinary turns use all 64.
              turn.receipt = { span, overflow: true };
              turn.truncated = true;
            } else turn.tools.set(key, span);
          }
        }
        if (span) {
          if (confirmedReceipt && turn.tools.has(key)) turn.receipt = { span, overflow: false };
          span.end = time;
          const settled = event.eventType === "item.completed" || event.eventType === "tool.execution.completed" || event.eventType === "delegation.completed";
          if (settled) {
            span.settled = true;
            span.failed = dynamic ? item.is_error === true : payload.status === "failed";
          }
          if (dynamic && stop?.source === "dispatch") {
            span.cancelled = true;
          } else if (!dynamic && settled && !span.cancelled) {
            const stoppedDispatch = stop?.source === "provider" && turn.stopReceipts.delete(stop.receipt);
            span.cancelled = stoppedDispatch || payload.status === "cancelled" || payload.status === "interrupted";
          }
          if (capture("OTEL_LOG_TOOL_CONTENT")) {
            if (dynamic && event.eventType === "item.started") {
              span.attributes["braintrust.input"] = argumentDiagnostics(item.arguments);
            } else if (delegation) {
              if (!settled && !span.attributes["braintrust.input"] && (delegationChild.prompt || delegationChild.summary)) {
                span.attributes["braintrust.input"] = cleanOutput(delegationChild.prompt ?? delegationChild.summary);
              } else if (settled && delegationChild.result) {
                span.attributes["braintrust.output"] = cleanOutput(delegationChild.result);
              }
            } else {
              if (canonicalTool && payload.name === "bash" && bashInput) {
                span.attributes["braintrust.input"] = JSON.stringify({ command: bashInput.command, hasArguments: bashInput.hasArguments });
              }
              span.attributes["braintrust.output"] = cleanOutput(dynamic ? outputText(item.result ?? item.error) : payload.output);
            }
            if (!dynamic && !delegation && payload.outputTruncated === true) turn.truncated = true;
          }
        } else turn.truncated = true;
      }
      if (event.eventType === "item.completed" && payload.kind === "usage" && typeof payload.usageMessageId === "string") {
        const key = payload.usageMessageId;
        if (turn.usage.has(key) || turn.usage.size < maxRows) {
          const usage = record(payload.usage), cache = record(usage.cache);
          const values: Attributes = { "gen_ai.operation.name": "chat", "gen_ai.request.model": input.model };
          for (const [name, value] of Object.entries({ "gen_ai.usage.input_tokens": usage.input, "gen_ai.usage.output_tokens": usage.output,
            "gen_ai.usage.cache_read.input_tokens": cache.read, "gen_ai.usage.cache_creation.input_tokens": cache.write,
            "paperclip.cost.usd": usage.costUsd })) if (finite(value)) values[name] = value;
          const previous = turn.usage.get(key);
          turn.usage.set(key, { ...makeSpan("opencode.model.usage", previous?.start ?? time, values), id: previous?.id ?? id(), end: time });
        } else turn.truncated = true;
      }
      if (event.eventType === "turn.cancelled" || event.eventType === "turn.interrupted") {
        for (const span of turn.tools.values()) {
          if (span.settled) continue;
          span.cancelled = true;
          span.end = time;
        }
      }
      if (["turn.completed", "turn.failed", "turn.cancelled", "turn.interrupted"].includes(event.eventType)) finish(event.eventType !== "turn.completed", time);
    },
    async close() {
      if (closed) return;
      closed = true;
      finish(true, Date.now());
      await Promise.all(pending);
    },
  };
}
