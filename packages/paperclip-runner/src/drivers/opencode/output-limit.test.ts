import { chmod, copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { OpenCodeServerDriver } from "./opencode-server-driver.js";
import type { PrpEvent } from "../../protocol/replay-contract.js";

const RUNAWAY = `E2E_${"QUIP_".repeat(400)}`;
const ANSWER = "Here is the actual final answer.";

// A provider message that OpenCode finished with `length` was cut off at the
// model output limit. Its text is incomplete and must never become the final
// answer; the turn gets the same single correction as an empty response.
it.each(["debate-then-answer", "limit-then-answer", "limit-twice", "normal"] as const)("does not settle an incomplete OpenCode response: %s", async mode => {
  const root = await mkdtemp(join(tmpdir(), "opencode-output-limit-"));
  const command = join(root, "fake-opencode.mjs");
  await copyFile(resolve("test/fixtures/fake-opencode-server.mjs"), command);
  await chmod(command, 0o755);
  const prompts: Record<string, any>[] = [];
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let streamOpened!: () => void;
  const opened = new Promise<void>(resolve => { streamOpened = resolve; });
  const queued: Uint8Array[] = [];
  const emit = (value: unknown) => { const frame = new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`); if (stream) stream.enqueue(frame); else queued.push(frame); };
  const driver = new OpenCodeServerDriver({
    model: "openrouter/controlled-model", runtimeDirectory: join(root, "runtime"), command,
    environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "controlled-fixture-key" },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/event") return new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; for (const frame of queued.splice(0)) controller.enqueue(frame); streamOpened(); } }), { headers: { "Content-Type": "text/event-stream" } });
      if (url.pathname.endsWith("/prompt_async")) {
        const prompt = JSON.parse(String(init?.body)); prompts.push(prompt);
        const sessionID = decodeURIComponent(url.pathname.split("/")[2]!);
        const number = prompts.length, messageID = `assistant-${number}`;
        const limited = mode === "limit-twice" || mode === "limit-then-answer" && number === 1;
        queueMicrotask(() => {
          emit({ type: "message.updated", properties: { info: { id: messageID, sessionID, role: "assistant" } } });
          if (mode === "debate-then-answer" && number === 1) {
            emit({ type: "message.part.updated", properties: { sessionID, part: { id: "planning", messageID,
              type: "text", text: "I will write the result now.", time: { start: 0, end: 1 } } } });
          }
          emit({ type: "message.part.updated", properties: { sessionID, part: { id: `part-${number}`, messageID,
            type: "text", text: limited ? RUNAWAY : mode === "debate-then-answer" && number === 1 ? "I keep narrating tool calls. Emit the tool call now." : ANSWER, time: { start: 1, end: 2 } } } });
          emit({ type: "message.updated", properties: { info: { id: messageID, sessionID, role: "assistant",
            finish: limited ? "length" : "stop", time: { completed: Date.now() }, tokens: { output: limited ? 32_000 : 12 } } } });
          emit({ type: "session.idle", properties: { sessionID } });
        });
        return new Response(null, { status: 204 });
      }
      return fetch(input, init);
    },
  });
  const session = await driver.openSession({ runId: "owned-run", normalizedSessionId: "owned-session", workingDirectory: root });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await opened;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const collect = async () => { const rows: PrpEvent[] = []; for await (const event of session.events()) {
      rows.push(event); if (["turn.completed", "turn.failed"].includes(event.eventType)) break;
    } return rows; };
    const collected = collect();
    await session.startTurn({ message: { role: "user", text: "Answer the current request." }, reasoningMode: "disabled" });
    const completed = Promise.race([collected, new Promise<PrpEvent[]>((_, reject) => {
      deadline = setTimeout(() => reject(new Error("Controlled provider produced no terminal event")), 5_000);
    })]);
    void completed.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5_001);
    const events = await completed;
    const final = events.filter(event => event.eventType === "item.completed" && event.payload.kind === "agentMessage" && event.payload.channel === "final");
    const diagnostics = events.filter(event => event.eventType === "harness.diagnostic" && event.payload.code === "opencode_output_limit_reached");
    if (mode === "debate-then-answer") {
      expect(prompts).toHaveLength(2);
      expect(JSON.stringify(prompts[1]!.parts)).toContain("explain the blocker");
      expect(final.map(event => event.payload.text)).toEqual([ANSWER]);
      return;
    }
    if (mode === "normal") {
      expect(events.at(-1)?.eventType).toBe("turn.completed");
      expect(final.map(event => event.payload.text)).toEqual([ANSWER]);
      expect(diagnostics).toHaveLength(0);
      expect(prompts).toHaveLength(1);
      return;
    }
    expect(prompts).toHaveLength(2);
    expect(JSON.stringify(prompts[1]!.parts)).toContain("reached the output limit and was discarded");
    expect(JSON.stringify(final)).not.toContain("QUIP");
    expect(diagnostics.length).toBeGreaterThanOrEqual(1);
    if (mode === "limit-then-answer") {
      expect(events.at(-1)?.eventType).toBe("turn.completed");
      expect(final.map(event => event.payload.text)).toEqual([ANSWER]);
    } else {
      expect(events.at(-1)?.eventType).toBe("turn.failed");
      expect(events.at(-1)?.payload).toMatchObject({ error: { code: "opencode_output_limit_reached" } });
      expect(final).toHaveLength(0);
    }
  } finally {
    clearTimeout(deadline);
    vi.useRealTimers();
    await session.close({ reason: "controlled test complete" });
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

// Recorded shape from staging run c7aaacab (DeepSeek v4.1 flash through
// OpenRouter): after real tool work, the first response and the first
// correction each ran to the output limit. The text-first second correction
// then wrote the requested answer, began its completion call as DSML text,
// and repeated inside that call until the output limit. The answer ended
// where the model chose to open the call, so the limit cut only the textual
// call. That answer is complete and must settle the turn. Prose cut off with
// no call after it, or an answer beside a textual work call, stays discarded.
const RUNAWAY_FINISH_CALL = `\n\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="paperclip_paperclip_finish">\n<｜DSML｜ parameter name="summary" string="true">${"\r\n".repeat(400)}`;
const RUNAWAY_WORK_CALL = RUNAWAY_FINISH_CALL.replace("paperclip_paperclip_finish", "paperclip_call_assigned_tool");
it.each(["finish-call", "work-call", "no-call"] as const)("keeps a complete text-first answer when only its textual call hit the output limit: %s", async mode => {
  const root = await mkdtemp(join(tmpdir(), "opencode-output-limit-text-first-"));
  const command = join(root, "fake-opencode.mjs");
  await copyFile(resolve("test/fixtures/fake-opencode-server.mjs"), command);
  await chmod(command, 0o755);
  const prompts: Record<string, any>[] = [];
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let streamOpened!: () => void;
  const opened = new Promise<void>(resolve => { streamOpened = resolve; });
  const queued: Uint8Array[] = [];
  const emit = (value: unknown) => { const frame = new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`); if (stream) stream.enqueue(frame); else queued.push(frame); };
  const driver = new OpenCodeServerDriver({
    model: "openrouter/controlled-model", runtimeDirectory: join(root, "runtime"), command,
    environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "controlled-fixture-key" },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/event") return new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; for (const frame of queued.splice(0)) controller.enqueue(frame); streamOpened(); } }), { headers: { "Content-Type": "text/event-stream" } });
      if (url.pathname.endsWith("/prompt_async")) {
        const prompt = JSON.parse(String(init?.body)); prompts.push(prompt);
        const sessionID = decodeURIComponent(url.pathname.split("/")[2]!);
        const number = prompts.length, messageID = `assistant-${number}`;
        queueMicrotask(() => {
          emit({ type: "message.updated", properties: { info: { id: messageID, sessionID, role: "assistant" } } });
          if (number === 1)
            emit({ type: "message.part.updated", properties: { part: { id: "native-work", messageID, sessionID, type: "tool", tool: "bash", callID: "call-work",
              state: { status: "completed", input: { command: "owned-controlled-command" }, output: "Published.", time: { start: 1, end: 2 } } } } });
          const text = number < 3 ? RUNAWAY
            : mode === "finish-call" ? `${ANSWER}${RUNAWAY_FINISH_CALL}`
            : mode === "work-call" ? `${ANSWER}${RUNAWAY_WORK_CALL}`
            : `${ANSWER} ${RUNAWAY}`;
          emit({ type: "message.part.updated", properties: { sessionID, part: { id: `part-${number}`, messageID, type: "text", text, time: { start: 3, end: 4 } } } });
          emit({ type: "message.updated", properties: { info: { id: messageID, sessionID, role: "assistant",
            finish: "length", time: { completed: Date.now() }, tokens: { output: 32_000 } } } });
          emit({ type: "session.idle", properties: { sessionID } });
        });
        return new Response(null, { status: 204 });
      }
      return fetch(input, init);
    },
  });
  const session = await driver.openSession({ runId: "owned-run", normalizedSessionId: "owned-session", workingDirectory: root });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await opened;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const collect = async () => { const rows: PrpEvent[] = []; for await (const event of session.events()) {
      rows.push(event); if (["turn.completed", "turn.failed"].includes(event.eventType)) break;
    } return rows; };
    const collected = collect();
    await session.startTurn({ message: { role: "user", text: "Answer the current request." }, reasoningMode: "disabled" });
    const completed = Promise.race([collected, new Promise<PrpEvent[]>((_, reject) => {
      deadline = setTimeout(() => reject(new Error("Controlled provider produced no terminal event")), 5_000);
    })]);
    void completed.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5_001);
    const events = await completed;
    expect(prompts).toHaveLength(3);
    expect(JSON.stringify(prompts[2]!.parts)).toContain("Start this response with a short plain-text final answer");
    const final = events.filter(event => event.eventType === "item.completed" && event.payload.kind === "agentMessage" && event.payload.channel === "final");
    const finalText = final.map(event => String(event.payload.text ?? "")).join("");
    expect(finalText).not.toContain("QUIP");
    expect(finalText).not.toContain("DSML");
    const kept = events.some(event => event.eventType === "harness.diagnostic" && event.payload.code === "opencode_textual_completion_call_discarded");
    expect(kept).toBe(mode === "finish-call");
    if (mode === "finish-call") {
      expect(events.at(-1)?.eventType).toBe("turn.completed");
      expect(final.map(event => event.payload.text)).toEqual([ANSWER]);
    } else {
      expect(events.at(-1)?.eventType).toBe("turn.failed");
      expect(events.at(-1)?.payload).toMatchObject({ error: { code: "opencode_output_limit_reached" } });
      expect(final).toHaveLength(0);
    }
  } finally {
    clearTimeout(deadline);
    vi.useRealTimers();
    await session.close({ reason: "controlled test complete" });
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
