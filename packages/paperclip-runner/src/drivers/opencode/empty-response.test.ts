import { chmod, copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { OpenCodeServerDriver } from "./opencode-server-driver.js";
import type { PrpEvent } from "../../protocol/replay-contract.js";

it.each(["reply", "reply-no-completion-tools", "reply-no-finish", "reply-tool-finish", "two-turn-idle", "slow-native-tool", "idle-stall", "tool-idle-stall", "empty-again", "request-fails", "normal", "foreign-idle", "queued-tool", "reasoning-echo", "reasoning-echo-text-first", "reasoning-echo-reasoning-after", "reasoning-echo-correction-matches", "review-recovered", "tool-call-markup", "closing-markup", "control-token-reply", "control-token-trailing", "tool-work-text", "tool-work-empty", "tool-work-text-finish-markup", "tool-work-text-finish-markup-control", "tool-work-text-review-markup", "tool-work-text-work-markup", "tool-work-text-mixed-markup", "tool-work-first-correction-finish-markup", "single-correction-finish-markup", "single-correction-work-markup", "finish-markup-first-reply", "stale-tool-work", "stale-review-update"] as const)("handles an empty OpenCode response: %s", async mode => {
  const root = await mkdtemp(join(tmpdir(), "opencode-empty-response-"));
  const command = join(root, "fake-opencode.mjs");
  await copyFile(resolve("test/fixtures/fake-opencode-server.mjs"), command);
  await chmod(command, 0o755);
  const prompts: Record<string, any>[] = [];
  // Recorded from chat-eval cohort 5 (tasks.website-task, DeepSeek v4.1 flash
  // through OpenRouter): the step's reasoning, then the same text again as an
  // ordinary text part, and no completion call.
  const recordedReasoning = "Task created and already executing (status in_progress, run dafb...). Good. Reply with link. Use finish. Keep concise.\n\nCompletion contract revision 1, criterion \"objective\". I should call paperclip_finish with done. Include evidence refs maybe task link. Let's do.";
  const recordedMarkup = "\n\n<｜DSML｜ calls>\n<｜DSML｜ invoke name=\"paperclip_paperclip_finish\">\n<｜DSML｜ parameter name=\"reportedWorkDisposition\" string=\"true\">done</｜DSML｜ parameter>\n<｜DSML｜ parameter name=\"summary\" string=\"true\">Created `website-fixture.txt` in the task workspace.</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>";
  // Recorded from chat-eval cohort 16: closing DSML tags streamed alone as
  // text (task-coordination.block-on-design), and a reply of a
  // begin-of-sentence token plus an imitation tool-output fragment
  // (cases.case-history).
  const recordedClosingMarkup = "\r\n</｜DSML｜ invoke>\n</｜DSML｜ calls>\r\n</｜DSML｜ invoke>\n</｜DSML｜ calls>\r\n</invoke>\r\n</｜DSML｜ parameter>\n";
  const recordedControlTokenReply = "<｜begin▁of▁sentence｜><?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<output>\nSearch output truncated. Let me search more specifically for \"case document\" and \"case events\".\n</output>";
  // Recorded shape from staging runs 04d348f3 and fbcecd8d (DeepSeek v4.1
  // flash through OpenRouter): after real tool work, the text-first
  // correction returned the requested answer, a blank line, then the
  // completion call written as DSML text.
  const recordedWorkMarkup = recordedMarkup.replace("paperclip_paperclip_finish", "paperclip_call_assigned_tool");
  // A work call in DeepSeek's call-token form names no tool the runner can
  // read, so a readable completion call after it cannot vouch for the reply.
  const unreadableWorkThenFinish = `\n\n<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>bash\n${recordedMarkup.trimStart()}`;
  const reviewMarkup = recordedMarkup.replace("paperclip_paperclip_finish", "paperclip_request_human_input");
  const textFirstMarkup = mode === "tool-work-text-review-markup" ? reviewMarkup : mode === "tool-work-text-work-markup" || mode === "single-correction-work-markup" ? recordedWorkMarkup : mode === "tool-work-text-mixed-markup" ? unreadableWorkThenFinish : recordedMarkup;
  const leakedText = mode === "review-recovered" || mode === "tool-work-text-review-markup" ? reviewMarkup : mode === "closing-markup" ? recordedClosingMarkup : mode === "control-token-reply" ? recordedControlTokenReply : recordedMarkup;
  let toolTimer: ReturnType<typeof setTimeout> | undefined;
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let streamOpened!: () => void;
  const opened = new Promise<void>(resolve => { streamOpened = resolve; });
  const queued: Uint8Array[] = [];
  const emit = (value: unknown) => { const frame = new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`); if (stream) stream.enqueue(frame); else queued.push(frame); };
  const driver = new OpenCodeServerDriver({
    model: "openrouter/controlled-model", runtimeDirectory: join(root, "runtime"), command,
    ...(mode === "reply-no-completion-tools" || mode === "stale-review-update" ? { addCompletionTools: false } : {}),
    environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "controlled-fixture-key" },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/event") return new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; for (const frame of queued.splice(0)) controller.enqueue(frame); streamOpened(); } }), { headers: { "Content-Type": "text/event-stream" } });
      if (url.pathname.endsWith("/prompt_async")) {
        const prompt = JSON.parse(String(init?.body)); prompts.push(prompt);
        if (prompts.length === 2 && mode === "request-fails") throw new Error("controlled correction request failed");
        const sessionID = decodeURIComponent(url.pathname.split("/")[2]!);
        const number = prompts.length, messageID = `assistant-${number}`;
        queueMicrotask(() => {
          if (mode === "foreign-idle") emit({ type: "session.idle", properties: { sessionID: "foreign-session" } });
          const incompleteHeader = number === 2 && ["reply-no-finish", "reply-tool-finish", "idle-stall", "tool-idle-stall", "two-turn-idle"].includes(mode)
            || mode === "two-turn-idle" && number === 4;
          const toolFinish = ["reply-tool-finish", "tool-idle-stall"].includes(mode) || mode === "two-turn-idle" && number === 2;
          emit({ type: "message.updated", properties: { info: { id: messageID, sessionID, role: "assistant",
            ...(incompleteHeader ? toolFinish ? { finish: "tool-calls" } : {} : { finish: "stop", time: { completed: Date.now() } }) } } });
          // Arm the first turn's idle grace before its late completed answer.
          if (mode === "two-turn-idle" && number === 2) emit({ type: "session.idle", properties: { sessionID } });
          if (mode === "slow-native-tool" && number === 2 || mode === "queued-tool") {
            const toolPart = { id: `native-${number}`, messageID, sessionID, type: "tool", tool: "bash", callID: `call-${number}`,
              state: { status: mode === "queued-tool" ? "pending" : "running", input: { command: "owned-controlled-command" } } };
            emit({ type: "message.part.updated", properties: { part: toolPart } });
            if (mode === "slow-native-tool") {
              emit({ type: "session.idle", properties: { sessionID } });
              toolTimer = setTimeout(() => {
                emit({ type: "message.part.updated", properties: { part: { ...toolPart, state: { ...toolPart.state, status: "completed", output: "Owned tool completed.", time: { start: 1, end: 2 } } } } });
                emit({ type: "message.part.updated", properties: { part: { id: `part-${number}`, messageID, sessionID, type: "text", text: "Here is the actual final answer.", time: { start: 3, end: 4 } } } });
                emit({ type: "session.idle", properties: { sessionID } });
              }, 22_000);
              return;
            }
          }
          // Recorded from chat-eval cohort 11 (documents-artifacts.write-plan):
          // the turn saved a document with a tool, then the step and its
          // correction both came back with no text and no completion call.
          // A late tool update from the first turn arrives while the second
          // turn is empty. It is not the second turn's work.
          if (mode === "stale-review-update" && number === 2)
            emit({ type: "message.part.updated", properties: { sessionID, part: { id: "review", messageID, sessionID, type: "text", text: reviewMarkup, time: { start: 1, end: 2 } } } });
          if (mode.startsWith("stale-") && number === 2)
            emit({ type: "message.part.updated", properties: { part: { id: "native-late", messageID: "assistant-1", sessionID, type: "tool", tool: "bash", callID: "call-late",
              state: { status: "completed", input: { command: "owned-controlled-command" }, output: "Late.", time: { start: 1, end: 2 } } } } });
          if (mode.startsWith("tool-work") && number === 1)
            emit({ type: "message.part.updated", properties: { part: { id: "native-work", messageID, sessionID, type: "tool", tool: "bash", callID: "call-work",
              state: { status: "completed", input: { command: "owned-controlled-command" }, output: "Saved.", time: { start: 1, end: 2 } } } } });
          if (mode === "reasoning-echo-reasoning-after" && number === 1) {
            emit({ type: "message.part.updated", properties: { sessionID, part: { id: "part-1-text", messageID, sessionID, type: "text", text: recordedReasoning, time: { start: 1, end: 2 } } } });
            emit({ type: "message.part.updated", properties: { sessionID, part: { id: "part-1-reasoning", messageID, sessionID, type: "reasoning", text: recordedReasoning, time: { start: 1, end: 3 } } } });
            emit({ type: "session.idle", properties: { sessionID } });
            emit({ type: "session.status", properties: { sessionID, status: { type: "idle" } } });
            return;
          }
          if (mode === "reasoning-echo-text-first" && number === 1) {
            const reasoningPart = { id: "part-1-reasoning", messageID, sessionID, type: "reasoning", text: recordedReasoning, time: { start: 1 } };
            emit({ type: "message.part.updated", properties: { sessionID, part: reasoningPart } });
            emit({ type: "message.part.updated", properties: { sessionID, part: { id: "part-1-text", messageID, sessionID, type: "text", text: recordedReasoning, time: { start: 3, end: 4 } } } });
            emit({ type: "message.part.updated", properties: { sessionID, part: { ...reasoningPart, time: { start: 1, end: 5 } } } });
            emit({ type: "session.idle", properties: { sessionID } });
            emit({ type: "session.status", properties: { sessionID, status: { type: "idle" } } });
            return;
          }
          if ((mode === "reasoning-echo" || mode === "reasoning-echo-correction-matches") && number === 1) {
            const reasoningPart = { id: "part-1-reasoning", messageID, sessionID, type: "reasoning", text: recordedReasoning, time: { start: 1, end: 2 } };
            const echo = { id: "part-1-text", messageID, sessionID, type: "text", text: "", time: { start: 3 } };
            emit({ type: "message.part.updated", properties: { sessionID, part: reasoningPart } });
            emit({ type: "message.part.updated", properties: { sessionID, part: echo } });
            emit({ type: "message.part.delta", properties: { sessionID, messageID, partID: echo.id, field: "text", delta: recordedReasoning.slice(0, 40) } });
            emit({ type: "message.part.delta", properties: { sessionID, messageID, partID: echo.id, field: "text", delta: `${recordedReasoning.slice(40)}\n` } });
            emit({ type: "message.part.updated", properties: { sessionID, part: { ...echo, text: `${recordedReasoning}\n`, time: { start: 3, end: 4 } } } });
            emit({ type: "session.idle", properties: { sessionID } });
            emit({ type: "session.status", properties: { sessionID, status: { type: "idle" } } });
            return;
          }
          if (mode === "finish-markup-first-reply" && number === 1 || mode.startsWith("tool-work-text-") && number === 3 || (mode === "single-correction-finish-markup" || mode === "single-correction-work-markup" || mode === "tool-work-first-correction-finish-markup") && number === 2) {
            const prose = number === 1 || mode === "tool-work-first-correction-finish-markup" ? "Premature prose before a textual call." : `Here is the actual final answer.${mode === "tool-work-text-finish-markup-control" ? "<｜end▁of▁sentence｜>" : ""}`;
            const text = `${prose}${textFirstMarkup}`;
            emit({ type: "message.part.updated", properties: { sessionID, part: { id: `part-${number}-text`, messageID, sessionID, type: "text", text, time: { start: 1, end: 2 } } } });
            emit({ type: "session.idle", properties: { sessionID } });
            emit({ type: "session.status", properties: { sessionID, status: { type: "idle" } } });
            return;
          }
          if ((mode === "tool-work-text-review-markup" && number <= 2) || ["review-recovered", "tool-call-markup", "closing-markup", "control-token-reply", "single-correction-finish-markup"].includes(mode) && number === 1) {
            const leaked = { id: "part-1-text", messageID, sessionID, type: "text", text: "", time: { start: 1 } };
            emit({ type: "message.part.updated", properties: { sessionID, part: leaked } });
            for (const delta of [leakedText.slice(0, 4), leakedText.slice(4, 9), leakedText.slice(9)])
              emit({ type: "message.part.delta", properties: { sessionID, messageID, partID: leaked.id, field: "text", delta } });
            emit({ type: "message.part.updated", properties: { sessionID, part: { ...leaked, text: leakedText, time: { start: 1, end: 2 } } } });
            emit({ type: "session.idle", properties: { sessionID } });
            emit({ type: "session.status", properties: { sessionID, status: { type: "idle" } } });
            return;
          }
          if (mode === "review-recovered" && number === 2) {
            emit({ type: "message.part.updated", properties: { part: { id: "real-review", messageID, sessionID, type: "tool",
              tool: "paperclip_request_human_input", callID: "review-call",
              state: { status: "completed", input: {}, output: "Review requested.", time: { start: 1, end: 2 } } } } });
          }
          const answer = mode === "normal" || mode === "control-token-trailing" || mode.startsWith("stale-") && number === 1 || mode === "foreign-idle" || mode === "queued-tool" || number === 3 && (mode === "tool-work-text" || mode === "tool-work-first-correction-finish-markup") || number === 2 && ["reply", "reply-no-completion-tools", "reply-no-finish", "reply-tool-finish", "two-turn-idle", "reasoning-echo", "reasoning-echo-text-first", "reasoning-echo-reasoning-after", "reasoning-echo-correction-matches", "review-recovered", "tool-call-markup", "closing-markup", "control-token-reply", "finish-markup-first-reply"].includes(mode);
          emit({ type: "message.part.updated", properties: { sessionID, part: { id: `part-${number}`, messageID,
            type: answer ? "text" : "reasoning", text: answer ? (mode === "reasoning-echo-correction-matches" ? recordedReasoning : mode === "control-token-trailing" ? "Here is the actual final answer.<｜end▁of▁sentence｜>" : "Here is the actual final answer.") : "Synthetic reasoning must not become the answer.", time: { start: 1, end: 2 } } } });
          emit({ type: "session.idle", properties: { sessionID } });
          emit({ type: "session.status", properties: { sessionID, status: { type: "idle" } } });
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
    // Real process/HTTP setup is complete. Only the controlled event stream
    // and production grace/tool timers advance on this virtual clock.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const observed: PrpEvent[] = [];
    const collect = async () => { const rows: PrpEvent[] = []; for await (const event of session.events()) {
      rows.push(event); observed.push(event); if (["turn.completed", "turn.failed"].includes(event.eventType)) break;
    } return rows; };
    const guard = (work: Promise<PrpEvent[]>, milliseconds: number) => {
      clearTimeout(deadline);
      const result = Promise.race([work, new Promise<PrpEvent[]>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("Controlled provider produced no terminal event")), milliseconds);
      })]);
      void result.catch(() => {});
      return result;
    };
    const collected = collect();
    const { turnId } = await session.startTurn({ message: { role: "user", text: "Answer the current request." }, reasoningMode: mode === "empty-again" || mode === "reply" || mode.startsWith("reasoning-echo") ? "default" : "disabled" });
    const completed = guard(collected, mode.endsWith("idle-stall") || mode === "slow-native-tool" ? 26_000 : 5_000);
    await vi.advanceTimersByTimeAsync(0);
    if (mode === "slow-native-tool") {
      await vi.advanceTimersByTimeAsync(20_001);
      expect(observed.some(event => ["turn.completed", "turn.failed"].includes(event.eventType))).toBe(false);
    }
    await vi.advanceTimersByTimeAsync(mode.endsWith("idle-stall") ? 20_001 : mode === "slow-native-tool" ? 1_999 : 5_001);
    const events = await completed;
    const succeeds = ["stale-tool-work", "stale-review-update", "tool-work-text", "tool-work-text-finish-markup", "tool-work-text-finish-markup-control", "tool-work-first-correction-finish-markup", "single-correction-finish-markup", "finish-markup-first-reply", "reply", "reply-no-completion-tools", "reply-no-finish", "reply-tool-finish", "two-turn-idle", "slow-native-tool", "normal", "foreign-idle", "queued-tool", "reasoning-echo", "reasoning-echo-text-first", "reasoning-echo-reasoning-after", "reasoning-echo-correction-matches", "review-recovered", "tool-call-markup", "closing-markup", "control-token-reply", "control-token-trailing"].includes(mode);
    expect(events.at(-1)?.eventType).toBe(succeeds ? "turn.completed" : "turn.failed");
    expect(events.filter(event => event.eventType === "turn.started")).toHaveLength(1);
    expect(events.every(event => !event.turnId || event.turnId === turnId)).toBe(true);
    const final = events.filter(event => event.eventType === "item.completed" && event.payload.kind === "agentMessage" && event.payload.channel === "final");
    expect(final.map(event => event.payload.text)).toEqual(succeeds ? [mode === "reasoning-echo-correction-matches" ? recordedReasoning : "Here is the actual final answer."] : []);
    // Only a turn that already did tool work gets the second, plain-text request.
    // A trailing end-of-sentence token after a real answer is not a degenerate reply.
    expect(prompts).toHaveLength(["normal", "foreign-idle", "queued-tool", "stale-tool-work", "stale-review-update", "control-token-trailing"].includes(mode) ? 1 : mode.startsWith("tool-work") ? 3 : 2);
    if (prompts.length > 1) expect(JSON.stringify(prompts[1]!.parts).includes("paperclip_finish")).toBe(mode !== "reply-no-completion-tools");
    if (prompts.length === 3) {
      expect(prompts[2]).toMatchObject({ providerID: prompts[0]!.providerID, modelID: prompts[0]!.modelID, system: prompts[0]!.system, variant: "paperclip-no-reasoning" });
      if (mode === "tool-work-text-review-markup") {
        for (const prompt of prompts.slice(1)) {
          expect(JSON.stringify(prompt.parts)).toContain("the tool did not run");
          expect(JSON.stringify(prompt.parts)).toContain("Before answering");
          expect(JSON.stringify(prompt.parts)).toContain("wait for its result");
        }
      }
      // Text first, so a chat reply survives a dropped call; then the
      // completion call that an execution task needs to settle.
      expect(JSON.stringify(prompts[2]!.parts)).toContain("Start this response with a short plain-text final answer");
      expect(JSON.stringify(prompts[2]!.parts)).toContain("After that text, submit paperclip_finish");
    }
    if (mode.startsWith("tool-work-text-") || mode.startsWith("single-correction-") || mode === "tool-work-first-correction-finish-markup" || mode === "finish-markup-first-reply") {
      // The textual call never reaches the person. Only an answer on the turn's
      // final correction, followed by nothing but the completion call, is kept;
      // prose beside a textual work call, in an ordinary reply, or on a
      // non-final correction stays discarded.
      const assistantText = events.filter(event => event.payload.kind === "agentMessage").map(event => String(event.payload.text ?? ""));
      expect(assistantText.join("")).not.toContain("DSML");
      expect(assistantText.join("")).not.toContain("<｜");
      expect(final.map(event => event.payload.text).join("")).not.toContain("Premature prose");
      const keepsAnswer = ["tool-work-text-finish-markup", "tool-work-text-finish-markup-control", "single-correction-finish-markup"].includes(mode);
      const kept = events.some(event => event.eventType === "harness.diagnostic" && event.payload.code === "opencode_textual_completion_call_discarded");
      expect(kept).toBe(keepsAnswer);
      const discarded = events.some(event => event.eventType === "harness.diagnostic" && event.payload.code === "opencode_tool_call_markup_discarded");
      expect(discarded).toBe(!keepsAnswer || mode === "single-correction-finish-markup");
    }
    if (["tool-work-empty", "tool-work-text-review-markup", "tool-work-text-work-markup", "tool-work-text-mixed-markup"].includes(mode)) expect(events.at(-1)?.payload).toMatchObject({ error: { code: "opencode_empty_response",
      message: "OpenCode ended without a final answer or accepted completion report after two corrections." } });
    if (mode === "single-correction-work-markup") expect(events.at(-1)?.payload).toMatchObject({ error: { code: "opencode_empty_response",
      message: "OpenCode ended without a final answer or accepted completion report after one correction." } });
    if (prompts.length >= 2) {
      expect(prompts[0]!.variant).toBe(mode === "empty-again" || mode === "reply" || mode.startsWith("reasoning-echo") ? "paperclip-default" : "paperclip-no-reasoning");
      expect(prompts[1]).toMatchObject({ providerID: prompts[0]!.providerID, modelID: prompts[0]!.modelID, system: prompts[0]!.system, variant: "paperclip-no-reasoning" });
      expect(JSON.stringify(prompts[1]!.parts)).toContain("Do not repeat completed actions");
    }
    if (mode === "reasoning-echo" || mode === "reasoning-echo-text-first") {
      // The repeated reasoning never reaches the person, as progress or as the reply.
      const assistantText = events.filter(event => event.payload.kind === "agentMessage").map(event => String(event.payload.text ?? ""));
      expect(assistantText.join("")).not.toContain(recordedReasoning.slice(0, 20));
      expect(events.some(event => event.eventType === "harness.diagnostic" && event.payload.code === "opencode_reasoning_echo_discarded")).toBe(true);
    }
    if (mode === "review-recovered") {
      expect(JSON.stringify(prompts[1]!.parts)).toContain("wait for its result");
      expect(events.filter(event => event.eventType === "tool.execution.completed").map(event => event.payload.name)).toEqual(["paperclip_request_human_input"]);
    }
    if (mode === "tool-call-markup" || mode === "closing-markup") {
      const assistantText = events.filter(event => event.payload.kind === "agentMessage").map(event => String(event.payload.text ?? ""));
      expect(assistantText.join("")).not.toContain("DSML");
      expect(assistantText.join("")).not.toContain("<｜");
      expect(events.some(event => event.eventType === "harness.diagnostic" && event.payload.code === "opencode_tool_call_markup_discarded")).toBe(true);
      expect(JSON.stringify(prompts[1]!.parts)).toContain("wrote a tool call as plain text");
    }
    if (mode === "control-token-reply") {
      // Neither progress nor the reply shows the degenerate text; the
      // correction asks for the answer the person is still owed.
      const assistantText = events.filter(event => event.payload.kind === "agentMessage").map(event => String(event.payload.text ?? ""));
      expect(assistantText.join("")).not.toContain("begin▁of▁sentence");
      expect(assistantText.join("")).not.toContain("Search output truncated");
      expect(events.some(event => event.eventType === "harness.diagnostic" && event.payload.code === "opencode_control_token_reply_discarded")).toBe(true);
      expect(JSON.stringify(prompts[1]!.parts)).toContain("raw model control tokens");
    }
    if (mode.startsWith("stale-")) {
      const nextEvents = collect();
      await session.startTurn({ message: { role: "user", text: "Answer the next request." }, reasoningMode: "disabled" });
      const nextCompleted = guard(nextEvents, 5_000);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5_001);
      const rows = await nextCompleted;
      expect(rows.at(-1)?.eventType).toBe("turn.failed");
      // One prompt and one correction; the earlier turn's tool update earns no plain-text request.
      expect(prompts).toHaveLength(3);
      if (mode === "stale-review-update") {
        const correction = JSON.stringify(prompts[2]!.parts);
        expect(correction).toContain("the tool did not run");
        expect(correction).not.toContain("plain text only");
        expect(correction).not.toContain("paperclip_finish");
      }
    }
    if (mode === "two-turn-idle") {
      const nextEvents = collect();
      const next = await session.startTurn({ message: { role: "user", text: "Answer the next request." }, reasoningMode: "disabled" });
      const nextCompleted = guard(nextEvents, 26_000);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(20_001);
      const rows = await nextCompleted;
      expect(rows.at(-1)?.eventType).toBe("turn.failed");
      expect(rows.every(event => !event.turnId || event.turnId === next.turnId)).toBe(true);
      expect(prompts).toHaveLength(4);
    }
  } finally {
    clearTimeout(deadline);
    clearTimeout(toolTimer);
    vi.useRealTimers();
    await session.close({ reason: "controlled test complete" });
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
