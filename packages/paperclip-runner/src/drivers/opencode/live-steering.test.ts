import { chmod, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createMockOpenCodeChatUpstream } from "../../../test-support/opencode-chat-upstream.js";
import type { PrpEvent } from "../../protocol/replay-contract.js";
import { OpenCodeServerDriver, resolvePinnedOpenCodeCommand } from "./opencode-server-driver.js";

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const isRead = (event: PrpEvent) => event.eventType === "item.started" && event.payload.kind === "userMessage";
const isTerminal = (event: PrpEvent) => ["turn.completed", "turn.cancelled", "turn.failed"].includes(event.eventType);

it("delivers several corrections to the pinned OpenCode while one command runs", async () => {
  const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-steering-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const corrections = ["CORRECTION-A", "CORRECTION-B", "CORRECTION-C"];
  const upstream = await createMockOpenCodeChatUpstream([
    { kind: "tool_call", id: "call_wait", name: "bash", arguments: { command: "sleep 3; echo finished", description: "Wait" } },
    { kind: "text", content: (body) => `Saw ${corrections.filter((text) => body.includes(text)).join(" ")} ${body.includes("finished") ? "after the command" : "early"}` },
  ]);
  cleanups.push(() => upstream.close());
  const session = await new OpenCodeServerDriver({
    model: "openrouter/deepseek/deepseek-v4-flash-0731", command: resolvePinnedOpenCodeCommand(), runtimeDirectory: join(root, "runtime"),
    environment: { PATH: process.env.PATH, PAPERCLIP_OPENROUTER_PROXY_URL: upstream.proxyUrl, PAPERCLIP_OPENROUTER_PROXY_TOKEN: "synthetic-proxy-token" },
  }).openSession({ runId: "run-steering", normalizedSessionId: "steering", workingDirectory: workspace });
  cleanups.push(() => session.close({ reason: "test finished" }));

  const { turnId } = await session.startTurn({ message: { role: "user", text: "Run it." } });
  const events: PrpEvent[] = [];
  const steered = (async () => {
    await vi.waitFor(() => expect(events.some((event) => event.eventType === "tool.execution.started")).toBe(true), { timeout: 15_000 });
    for (const text of corrections) await session.steer!({ turnId, message: { role: "user", text } });
    expect(events.filter(isRead)).toHaveLength(1);
  })();
  for await (const event of session.events()) { events.push(event); if (isTerminal(event)) break; }
  await steered;

  expect(events.filter(isRead)).toHaveLength(4);
  expect(new Set(events.filter(isRead).map((event) => event.itemId)).size).toBe(4);
  expect(events.at(-1)).toMatchObject({ eventType: "turn.completed", turnId });
  expect(events.some((event) => event.eventType === "item.completed" && event.payload.channel === "final"
    && event.payload.text === "Saw CORRECTION-A CORRECTION-B CORRECTION-C after the command")).toBe(true);
  await expect(session.steer!({ turnId, message: { role: "user", text: "Late" } })).rejects.toThrow("stale");
}, 45_000);

describe("OpenCode corrections that arrive as the turn ends", () => {
  async function controlled() {
    const root = await mkdtemp(join(tmpdir(), "opencode-steering-end-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const command = join(root, "fake-opencode.mjs");
    await copyFile(resolve("test/fixtures/fake-opencode-server.mjs"), command);
    await chmod(command, 0o755);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    let streamOpened!: () => void;
    const opened = new Promise<void>((done) => { streamOpened = done; });
    let sessionID = "";
    const prompts: string[] = [];
    const state = { refuse: false, textFirst: false };
    const send = (type: string, properties: Record<string, unknown>) =>
      stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type, properties: { sessionID, ...properties } })}\n\n`));
    const session = await new OpenCodeServerDriver({
      model: "openrouter/controlled-model", runtimeDirectory: join(root, "runtime"), command,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "controlled-fixture-key" },
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/event") return new Response(new ReadableStream<Uint8Array>({
          start(controller) { stream = controller; streamOpened(); },
        }), { headers: { "Content-Type": "text/event-stream" } });
        if (url.pathname.endsWith("/prompt_async")) {
          if (state.refuse) return new Response("busy", { status: 500 });
          sessionID = decodeURIComponent(url.pathname.split("/")[2]!);
          prompts.push(JSON.parse(String(init?.body)).parts[0].text);
          const id = `user-${prompts.length}`;
          const reports = [
            () => send("message.updated", { info: { id, sessionID, role: "user" } }),
            () => send("message.part.updated", { part: { id: `${id}-text`, messageID: id, sessionID, type: "text", text: prompts.at(-1) } }),
          ];
          for (const report of state.textFirst ? reports.reverse() : reports) report();
          return new Response(null, { status: 204 });
        }
        if (url.pathname.endsWith("/abort")) return Response.json(true);
        return fetch(input, init);
      },
    }).openSession({ runId: "run", normalizedSessionId: "session", workingDirectory: root });
    cleanups.push(() => session.close({ reason: "test finished" }));
    await opened;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    cleanups.push(() => { vi.useRealTimers(); });
    const events: PrpEvent[] = [];
    void (async () => { for await (const event of session.events()) events.push(event); })();
    const flush = () => vi.advanceTimersByTimeAsync(0);
    const respond = async (id: string, parentID: string, text: string, finish = "stop") => {
      send("message.updated", { info: { id, sessionID, role: "assistant", parentID, finish, time: { completed: 2 } } });
      send("message.part.updated", { part: { id: `${id}-text`, messageID: id, sessionID, type: "text", text, time: { start: 1, end: 2 } } });
      await flush();
    };
    const idle = async () => { send("session.idle", {}); await flush(); };
    const { turnId } = await session.startTurn({ message: { role: "user", text: "First" } });
    await respond("answer-1", "user-1", "One");
    const steer = (text: string) => session.steer!({ turnId, message: { role: "user", text } });
    return { session, send, events, prompts, state, turnId, respond, idle, steer, terminal: () => events.filter(isTerminal).map((event) => event.eventType) };
  }

  it("keeps the turn open for the response that follows the idle report", async () => {
    const fixture = await controlled();
    await fixture.steer("Second");
    await fixture.idle();
    expect(fixture.terminal()).toEqual([]);
    await fixture.respond("answer-2", "user-2", "Two");
    expect(fixture.events.filter(isRead).map((event) => event.itemId)).toEqual([expect.stringMatching(/:input$/), "user-2"]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fixture.terminal()).toEqual([]);
    await fixture.idle();
    expect(fixture.terminal()).toEqual(["turn.completed"]);
  });

  it("asks once for the missing response and reports only the person's message as read", async () => {
    const fixture = await controlled();
    await fixture.steer("Second");
    await fixture.idle();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(fixture.prompts.slice(1)).toEqual(["Second", expect.stringContaining("did not answer it yet")]);
    await fixture.respond("answer-2", "user-3", "Two");
    expect(fixture.events.filter(isRead).map((event) => event.itemId)).toEqual([expect.stringMatching(/:input$/), "user-2"]);
    await fixture.idle();
    expect(fixture.terminal()).toEqual(["turn.completed"]);
  });

  it("fails the turn when the message stays unread, so recovery still delivers it", async () => {
    const fixture = await controlled();
    await fixture.steer("Second");
    await fixture.idle();
    await vi.advanceTimersByTimeAsync(10_001);
    await fixture.idle();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(fixture.terminal()).toEqual(["turn.failed"]);
    expect(fixture.events.filter(isRead)).toHaveLength(1);
    expect(fixture.prompts).toHaveLength(3);
  });

  it("does not fail a turn that works again, also through a compaction", async () => {
    const fixture = await controlled();
    await fixture.steer("Second");
    await fixture.idle();
    await vi.advanceTimersByTimeAsync(10_001);
    fixture.send("session.status", { status: { type: "busy" } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.terminal()).toEqual([]);
    // The first message after a compaction answers a message OpenCode wrote.
    fixture.send("message.updated", { info: { id: "continue", role: "user" } });
    await fixture.respond("answer-2", "continue", "Two");
    expect(fixture.events.filter(isRead).map((event) => event.itemId)).toEqual([expect.stringMatching(/:input$/), "user-2"]);
    await fixture.idle();
    expect(fixture.terminal()).toEqual(["turn.completed"]);
  });

  it("recognizes a message whose text OpenCode reports first", async () => {
    const fixture = await controlled();
    fixture.state.textFirst = true;
    await fixture.steer("Second");
    await fixture.respond("answer-2", "user-2", "Two");
    expect(fixture.events.filter(isRead)).toHaveLength(2);
    await fixture.idle();
    expect(fixture.terminal()).toEqual(["turn.completed"]);
  });

  it("stops an idle turn that waits for such a response", async () => {
    const fixture = await controlled();
    await fixture.steer("Second");
    await fixture.idle();
    await fixture.session.interrupt!({ turnId: fixture.turnId });
    expect(fixture.terminal()).toEqual(["turn.cancelled"]);
  });

  it("reports a refused correction and still completes the turn", async () => {
    const fixture = await controlled();
    fixture.state.refuse = true;
    await expect(fixture.steer("Second")).rejects.toThrow();
    await fixture.idle();
    expect(fixture.terminal()).toEqual(["turn.completed"]);
  });

  const finalText = (events: PrpEvent[]) => events.filter((event) => event.eventType === "item.completed" &&
    (event.payload as { channel?: string }).channel === "final").map((event) => (event.payload as { text: string }).text);

  it("keeps the answer to each message in the final text", async () => {
    const fixture = await controlled();
    await fixture.steer("Second");
    await fixture.respond("answer-2", "user-2", "Two");
    await fixture.steer("Third");
    await fixture.respond("answer-3", "user-3", "Three");
    await fixture.idle();
    expect(finalText(fixture.events)).toEqual(["One\n\nTwo\n\nThree"]);
  });

  it("keeps an answer whose response ends with the result report", async () => {
    const fixture = await controlled();
    await fixture.respond("answer-1b", "user-1", "One, complete", "tool-calls");
    await fixture.steer("Second");
    await fixture.respond("answer-2", "user-2", "Two");
    await fixture.idle();
    expect(finalText(fixture.events)).toEqual(["One, complete\n\nTwo"]);
  });

  it("leaves out a note before a tool call and an answer that the last one repeats", async () => {
    const fixture = await controlled();
    await fixture.steer("Second");
    await fixture.respond("note", "user-1", "Let me look that up", "tool-calls");
    fixture.send("message.part.updated", { part: { id: "read", messageID: "note", type: "tool", tool: "read", callID: "call-1", state: { status: "completed", input: {}, output: "ok" } } });
    await fixture.respond("answer-2", "user-2", "Two");
    await fixture.steer("Third");
    await fixture.respond("answer-3", "user-3", "One, two and three.");
    await fixture.idle();
    expect(finalText(fixture.events)).toEqual(["One, two and three."]);
  });
});
