import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recoveryPostgresSupport as support } from "./helpers/recovery-postgres.js";
import { startRunnerApiTestServer } from "./helpers/runner-api-server.js";

if (!support.supported) console.warn(`Skipping question card description tests: ${support.reason}`);
describe.skipIf(!support.supported)("request_human_input question card description", () => {
  let server: Awaited<ReturnType<typeof startRunnerApiTestServer>>;
  beforeAll(async () => { server = await startRunnerApiTestServer(); }, 60_000);
  afterAll(async () => { await server?.close(); });

  const prompt = "I can't hire Morgan because hiring is turned off for me.";
  const description = "Turn it on from my [permissions page](/COM/agents/lead/permissions), or use the [hire form](/COM/agents/new).";
  const options = [{ id: "enable", label: "Turn on hiring" }, { id: "self", label: "I'll hire Morgan" }];
  const questionSet = { schema: "paperclip.question_set.v1", questions: [{ id: "proceed", prompt: "How should we proceed?",
    required: true, answerMode: "single_select", options }] };
  const flat = { questions: [{ id: "proceed", prompt: "How should we proceed?", required: true, selectionMode: "single", options }] };
  const ask = async (payload: Record<string, unknown>) => {
    const f = await server.fixture({ disableWakeOnDemand: true, connectionScenario: "fresh" });
    const send = () => f.authority.execute({ tool: "request_human_input", callId: randomUUID(), arguments: {
      idempotencyKey: "hire-morgan", interactionKind: "questions", title: "Hire Morgan", prompt, continuationPolicy: "wake_assignee", payload,
    } }) as Promise<{ interaction: { id: string; summary: string; payload: { questionSet?: { description?: string } } } }>;
    return { send, card: (await send()).interaction };
  };

  it("keeps a description sent beside flat questions, and replays the same card", async () => {
    const { send, card } = await ask({ ...flat, description });
    expect(card.summary).toBe(`${prompt}\n\n${description}`);
    expect((await send()).interaction.id).toBe(card.id);
  });

  it("moves a description sent beside a question set into that set", async () => {
    const { card } = await ask({ questionSet, description });
    expect(card.payload.questionSet?.description).toBe(description);
    expect(card.summary).toBe(prompt);
  });

  it("keeps both texts when the question set already has its own description", async () => {
    const { card } = await ask({ questionSet: { ...questionSet, description: "Hiring needs a person." }, description });
    expect(card.payload.questionSet?.description).toBe(`Hiring needs a person.\n\n${description}`);
  });

  it("does not repeat a description that the card already shows", async () => {
    expect((await ask({ questionSet: { ...questionSet, description }, description })).card.payload.questionSet?.description).toBe(description);
    expect((await ask({ ...flat, description: prompt })).card.summary).toBe(prompt);
  });

  it("refuses flat questions whose text does not fit, instead of cutting it", async () => {
    await expect(ask({ ...flat, description: "d".repeat(1000) })).rejects.toThrow(/questionSet\.description/);
  });
});
