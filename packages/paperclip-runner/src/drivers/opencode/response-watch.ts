import { Transform, type TransformCallback } from "node:stream";

/**
 * Watches one streamed chat-completions response on its way to OpenCode.
 *
 * OpenCode runs a tool call as soon as its arguments are complete JSON and then
 * ignores every further argument character for that call, but it does not start
 * the next step until the response ends. Some hosts keep generating after the
 * last complete call, up to the output limit, so the person waits minutes for
 * output that nothing reads. When every tool call is complete and nothing
 * OpenCode can use has arrived for a grace period, the watch ends the response
 * the way the provider would have. The calls already reached OpenCode and are
 * never sent again, so ending the response cannot repeat a tool.
 *
 * A response without a complete tool call, or with one still being written, is
 * never ended here, however long or repetitive it is.
 */
export interface OpenCodeResponsePolicy {
  /** Time without usable output, after every tool call is complete, before the response is ended. */
  trailingOutputGraceMs: number;
  /** Age at which a response that is still streaming is reported once. */
  slowResponseMs: number;
}

/**
 * The grace also bounds the pause a host may take between two parallel calls.
 * A call that would have come later is not lost: the model asks again once it
 * has the first results.
 */
export const DEFAULT_OPENCODE_RESPONSE_POLICY: OpenCodeResponsePolicy = {
  trailingOutputGraceMs: 15_000,
  slowResponseMs: 60_000,
};

export const PROVIDER_RESPONSE_DIAGNOSTIC_SCHEMA = "paperclip.opencode.provider-response-diagnostic/v1";
export const PROVIDER_RESPONSE_OUTCOMES = ["streaming", "completed", "interrupted", "trailing_output_ended"] as const;
const FINISH_REASONS = ["stop", "length", "tool_calls", "content_filter", "error"] as const;

/** Sizes, counts and timings of one response. Never any of its content. */
export interface OpenCodeProviderResponseDiagnostic {
  schema: typeof PROVIDER_RESPONSE_DIAGNOSTIC_SCHEMA;
  outcome: (typeof PROVIDER_RESPONSE_OUTCOMES)[number];
  providerRequestId: string | null;
  elapsedMs: number;
  /** Time since the last output OpenCode can use, or null before any. */
  usableIdleMs: number | null;
  /** Time since the last data frame of any kind, or null before any. */
  frameIdleMs: number | null;
  frames: number;
  /** Data frames that carried no output characters. */
  emptyFrames: number;
  keepAlives: number;
  reasoningChars: number;
  textChars: number;
  toolArgumentChars: number;
  /** Argument characters after a call was complete, which OpenCode ignores. */
  ignoredArgumentChars: number;
  whitespaceChars: number;
  toolCalls: number;
  incompleteToolCalls: number;
  /** How much of the latest output repeats at one fixed distance, 0 to 100. */
  tailRepeatPercent: number;
  finishReason: (typeof FINISH_REASONS)[number] | "other" | null;
  completionTokens: number | null;
}

const PARTIAL_LINE_LIMIT = 1024 * 1024;
const ARGUMENT_LIMIT = 4 * 1024 * 1024;
const TAIL_LENGTH = 4_096;
const MAX_REPEAT_DISTANCE = 512;
const REQUEST_ID = /^[A-Za-z0-9_.:-]{1,240}$/;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function whitespaceCount(value: string): number {
  return value.length - value.replace(/\s+/g, "").length;
}

/** Collects one call's arguments and says when they are the complete JSON object OpenCode runs. */
class ToolArguments {
  complete = false;
  #text = "";
  #depth = 0;
  #inString = false;
  #escaped = false;
  #abandoned = false;

  append(delta: string): void {
    if (this.complete || this.#abandoned) return;
    let closed = false;
    for (const character of delta) {
      if (this.#inString) {
        if (this.#escaped) this.#escaped = false;
        else if (character === "\\") this.#escaped = true;
        else if (character === '"') this.#inString = false;
      } else if (character === '"') this.#inString = true;
      else if (character === "{" || character === "[") this.#depth += 1;
      else if (character === "}" || character === "]") {
        this.#depth -= 1;
        if (this.#depth === 0) closed = true;
      }
    }
    this.#text += delta;
    if (this.#text.length > ARGUMENT_LIMIT) {
      this.#abandoned = true;
      this.#text = "";
      return;
    }
    // Like OpenCode, look at the arguments only at the end of each delta.
    if (!closed || this.#depth !== 0 || this.#inString) return;
    try {
      JSON.parse(this.#text);
      this.complete = true;
      this.#text = "";
    } catch { /* Not a complete call: OpenCode is still waiting too. */ }
  }
}

function tailRepeatPercent(tail: string): number {
  if (tail.length < 64) return 0;
  let best = 0;
  for (let distance = 1; distance <= Math.min(MAX_REPEAT_DISTANCE, tail.length >> 1); distance += 1) {
    let same = 0;
    for (let index = distance; index < tail.length; index += 1)
      if (tail.charCodeAt(index) === tail.charCodeAt(index - distance)) same += 1;
    best = Math.max(best, same / (tail.length - distance));
  }
  return Math.floor(best * 100);
}

export interface OpenCodeResponseWatch {
  stream: Transform;
  /** True once the watch ended the response itself. */
  endedEarly(): boolean;
  /** Stops the timers and reports a response worth looking at. */
  settle(completed: boolean): void;
}

export function createOpenCodeResponseWatch(input: {
  contentType: string | undefined;
  contentEncoding: string | undefined;
  policy?: Partial<OpenCodeResponsePolicy>;
  onDiagnostic?: (diagnostic: OpenCodeProviderResponseDiagnostic) => void;
  now?: () => number;
}): OpenCodeResponseWatch {
  const policy = { ...DEFAULT_OPENCODE_RESPONSE_POLICY, ...input.policy };
  const now = input.now ?? Date.now;
  const startedAt = now();
  const calls = new Map<number, ToolArguments>();
  let watching = /^text\/event-stream\b/i.test(input.contentType ?? "")
    && (!input.contentEncoding || input.contentEncoding === "identity");
  let held: Buffer = Buffer.alloc(0);
  let ended = false;
  let settled = false;
  let finishSeen = false;
  let usableAt: number | null = null;
  let frameAt: number | null = null;
  let tail = "";
  let responseIdentity: Record<string, unknown> = {};
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const totals = {
    frames: 0, emptyFrames: 0, keepAlives: 0, reasoningChars: 0, textChars: 0, toolArgumentChars: 0,
    ignoredArgumentChars: 0, whitespaceChars: 0, finishReason: null as OpenCodeProviderResponseDiagnostic["finishReason"],
    completionTokens: null as number | null,
  };

  const incomplete = () => [...calls.values()].filter((call) => !call.complete).length;
  const report = (outcome: OpenCodeProviderResponseDiagnostic["outcome"]) => {
    const at = now();
    const since = (value: number | null) => value === null ? null : Math.max(0, Math.round(at - value));
    const id = responseIdentity.id;
    try {
      input.onDiagnostic?.({
        schema: PROVIDER_RESPONSE_DIAGNOSTIC_SCHEMA,
        outcome,
        providerRequestId: typeof id === "string" && REQUEST_ID.test(id) ? id : null,
        elapsedMs: Math.max(0, Math.round(at - startedAt)),
        usableIdleMs: since(usableAt),
        frameIdleMs: since(frameAt),
        ...totals,
        toolCalls: calls.size,
        incompleteToolCalls: incomplete(),
        tailRepeatPercent: tailRepeatPercent(tail),
      });
    } catch { /* Reporting never affects the response. */ }
  };

  const slowTimer = watching ? setTimeout(() => report("streaming"), policy.slowResponseMs) : undefined;
  slowTimer?.unref();
  const stopTimers = () => {
    clearTimeout(slowTimer);
    clearTimeout(graceTimer);
    graceTimer = undefined;
  };
  const stopWatching = () => {
    watching = false;
    clearTimeout(graceTimer);
    graceTimer = undefined;
  };

  const armGrace = (delayMs: number) => {
    graceTimer = setTimeout(() => {
      graceTimer = undefined;
      if (!watching || ended || settled || calls.size === 0 || incomplete() > 0) return;
      const remaining = policy.trailingOutputGraceMs - (now() - (usableAt ?? now()));
      if (remaining > 0) return armGrace(remaining);
      endResponse();
    }, delayMs);
    graceTimer.unref();
  };

  const observeOutput = (value: unknown, field: "reasoningChars" | "textChars"): number => {
    if (typeof value !== "string" || !value) return 0;
    const whitespace = whitespaceCount(value);
    totals[field] += value.length;
    totals.whitespaceChars += whitespace;
    tail = `${tail}${value}`.slice(-TAIL_LENGTH);
    if (whitespace < value.length) usableAt = now();
    return value.length;
  };

  const observeToolCalls = (value: unknown): number => {
    if (!Array.isArray(value)) return 0;
    let characters = 0;
    for (const entry of value) {
      const { index, function: detail } = record(entry);
      const key = typeof index === "number" ? index : calls.size;
      const text = record(detail).arguments;
      let call = calls.get(key);
      if (!call) {
        call = new ToolArguments();
        calls.set(key, call);
        usableAt = now();
      }
      if (typeof text !== "string" || !text) continue;
      characters += text.length;
      totals.whitespaceChars += whitespaceCount(text);
      tail = `${tail}${text}`.slice(-TAIL_LENGTH);
      if (call.complete) {
        totals.ignoredArgumentChars += text.length;
        continue;
      }
      totals.toolArgumentChars += text.length;
      usableAt = now();
      call.append(text);
    }
    return characters;
  };

  const observeLine = (line: string) => {
    if (line.startsWith(":")) { totals.keepAlives += 1; return; }
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data) return;
    // The provider is closing the response itself, or OpenCode must see its error.
    if (data === "[DONE]") return stopWatching();
    const frame = record(JSON.parse(data));
    if (frame.error !== undefined && frame.error !== null) return stopWatching();
    totals.frames += 1;
    frameAt = now();
    if (responseIdentity.id === undefined && frame.id !== undefined)
      responseIdentity = { id: frame.id, created: frame.created, model: frame.model };
    const completionTokens = record(frame.usage).completion_tokens;
    if (typeof completionTokens === "number" && Number.isSafeInteger(completionTokens) && completionTokens >= 0)
      totals.completionTokens = completionTokens;
    let characters = 0;
    for (const value of Array.isArray(frame.choices) ? frame.choices : []) {
      const choice = record(value);
      const delta = record(choice.delta);
      characters += observeOutput(delta.reasoning_content ?? delta.reasoning, "reasoningChars")
        + observeOutput(delta.content, "textChars")
        + observeToolCalls(delta.tool_calls);
      if (typeof choice.finish_reason === "string") {
        finishSeen = true;
        totals.finishReason = FINISH_REASONS.find((reason) => reason === choice.finish_reason) ?? "other";
      }
    }
    if (characters === 0) totals.emptyFrames += 1;
    if (!graceTimer && calls.size > 0 && incomplete() === 0) armGrace(policy.trailingOutputGraceMs);
  };

  const stream = new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
      if (ended) return callback();
      if (!watching) return callback(null, chunk);
      // Forward whole lines at once and hold only an unfinished one, which
      // OpenCode could not read yet, so the response can always end cleanly.
      const pending = held.length > 0 ? Buffer.concat([held, chunk]) : chunk;
      const boundary = pending.lastIndexOf(0x0a) + 1;
      held = pending.subarray(boundary);
      if (boundary > 0) {
        const lines = pending.subarray(0, boundary);
        this.push(lines);
        try {
          for (const line of lines.toString("utf8").split("\n")) if (watching) observeLine(line.replace(/\r$/, ""));
        } catch { stopWatching(); }
      }
      if (!watching || held.length > PARTIAL_LINE_LIMIT) {
        stopWatching();
        if (held.length > 0) this.push(held);
        held = Buffer.alloc(0);
      }
      callback();
    },
    flush(callback: TransformCallback) {
      if (!ended && held.length > 0) this.push(held);
      held = Buffer.alloc(0);
      callback();
    },
  });

  const endResponse = () => {
    ended = true;
    held = Buffer.alloc(0);
    const finish = finishSeen ? "" : `data: ${JSON.stringify({
      ...responseIdentity,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    })}\n\n`;
    // The first line break closes an event whose blank line has not arrived.
    stream.push(`\n${finish}data: [DONE]\n\n`);
    stream.push(null);
  };

  return {
    stream,
    endedEarly: () => ended,
    settle(completed) {
      if (settled) return;
      settled = true;
      stopTimers();
      if (ended) report("trailing_output_ended");
      else if (slowTimer && now() - startedAt >= policy.slowResponseMs) report(completed ? "completed" : "interrupted");
    },
  };
}
