import { describe, expect, it, vi } from "vitest";
import { fastResponsePrompt, runFastResponseProvider } from "../services/fast-response-provider.js";

const fallback = "I'll look into this and reply here.";

function generate(message: string, text: string, signal = AbortSignal.timeout(3000)) {
  const context = { agentName: "Alex", message };
  const fetch = vi.fn(async () => Response.json({
    id: "receipt-1",
    model: "openai/gpt-oss-120b",
    created: 1,
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }],
    usage: { prompt_tokens: 80, completion_tokens: 12, total_tokens: 92, cost: 0.00001 },
  }));
  const outcome = runFastResponseProvider({
    context,
    prompt: fastResponsePrompt(context),
    signal,
    metadata: { provider: "openrouter", method: "api_key" },
    model: "openai/gpt-oss-120b",
    credential: "fixture",
  }, { fetch });
  return { fetch, outcome };
}

describe("fast response acknowledgements", () => {
  it.each([
    "Do you have access to our GitHub org?",
    "Can you see my calendar?",
    "Could you read the latest messages in our private channel?",
    "Can you read Alex’s Slack message and summarize it?",
    "Summarize the thread at https://example.org/thread/123",
    "Can you open the linked document?",
  ])("avoids inference for unverified access requests (%s)", async (message) => {
    const { fetch, outcome } = generate(message, "Yes.");
    expect(await outcome).toMatchObject({
      text: fallback,
      noProviderWork: true,
      receipt: { inputTokens: 0, outputTokens: 0, costCents: "0.0000000", costStatus: "estimated" },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    "Reply with exactly `Ready to launch`.",
    'Your entire reply must be exactly "Refund processed". No other words.',
    "Please respond only with “Purchase approved”.",
    "The only text I want back is `Service restored`.",
  ])("treats quoted wording as text without inventing a task (%s)", async (message) => {
    const { fetch, outcome } = generate(message, "I’ll prepare the launch response.");
    expect(await outcome).toMatchObject({ text: "I’ll review the requested wording.", noProviderWork: true });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not acknowledge cancelled requests locally", async () => {
    const { outcome, fetch } = generate("Can you see my calendar?", "Yes.", AbortSignal.abort());
    expect(await outcome).toMatchObject({ errorCode: "timeout", noProviderWork: true });
    expect((await outcome).text).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("discards a copied literal before it can turn into a visible fallback", async () => {
    const { outcome } = generate('Review this and reply with "Yes."', "Yes.");
    expect(await outcome).toMatchObject({ errorCode: "invalid_output", receipt: { costStatus: "reported" } });
    expect((await outcome).text).toBeUndefined();
  });

  it.each([
    ["Would this simplify storage?", "Yes, it would."],
    ["Would this simplify storage?", "Moving the data wouldn't simplify things."],
    ["Do you need a key?", "I’ll check. No API key is required."],
    ["What is the capital of Australia?", "Canberra."],
    ["Review this plan", "I recommend PostgreSQL."],
    ["Check the logs", "I already checked the logs."],
    ["Review the release", "Done in 10 minutes."],
    ["Review feedback", "I can't access Slack."],
    ["Review the launch", "I’ll prepare the launch response."],
    ["Check the page", "I’ll inspect the page, capture a screenshot."],
    ["Check the page", "I’ll check the page, then take a screenshot."],
    ["Review the layout", "I’ll check the example and prepare a screenshot."],
    ["Check the sync issue", "I’ll reproduce it and record a clip."],
    ["Measure the delay", "I’ll check the latency and prepare a chart."],
    ["Review the release", "I’ll draft the maintenance announcement."],
    ["In Spanish, please. Give me three options.", "Revisaré tres versiones."],
    ["Spanish would be ideal for the sign.", "Revisaré la solicitud."],
    ["Translate the product overview into German.", "Ich werde die Produktübersicht prüfen."],
  ])("replaces an unsafe acknowledgement and retains the provider charge (%s, %s)", async (message, text) => {
    const { fetch, outcome } = generate(message, text);
    expect(await outcome).toMatchObject({
      text: fallback,
      receipt: { costStatus: "reported", inputTokens: 80, outputTokens: 12, costCents: "0.0010000" },
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("keeps a Spanish fallback for a Spanish writing commitment", async () => {
    const { outcome } = generate("Redacta un mensaje en inglés.", "Redactaré un mensaje.");
    expect((await outcome).text).toBe("Revisaré la solicitud.");
  });

  it.each([
    ["Would that simplify things?", "I’ll compare the two designs."],
    ["Do you need an API key?", "I’ll check whether a key is needed."],
    ["Can you review my draft?", "I’ll review the draft."],
    ["Can you get a screenshot?", "I’ll check whether I can capture a screenshot."],
    ["Review the launch", "I’ll prepare for the launch review."],
    ["Review my announcement", "I’ll review the draft announcement."],
    ["Reply with exactly three options.", "I’ll review the options."],
    ["Check the button labeled “Reply with exactly this text”.", "I’ll check the button."],
    ["Revisa el informe.", "Revisaré el informe."],
    ["Compare les versions du menu.", "Je comparerai les versions."],
    ["Compare the files.", "I’ll compare the totals in the files."],
  ])("keeps the subject and intended action (%s)", async (message, text) => {
    const { fetch, outcome } = generate(message, text);
    expect((await outcome).text).toBe(text);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("uses the same language instruction for bounding and sending the prompt", async () => {
    const { fetch, outcome } = generate("In French, please.", "I’ll review the wording.");
    await outcome;
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    const { messages } = JSON.parse(String(init.body));
    expect(messages[0].content[0].text).toContain("entirely in English");
    expect(JSON.parse(messages[1].content).message).toBe("In French, please.");
  });
});
