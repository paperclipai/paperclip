import { describe, expect, it } from "vitest";
import { diffUsage, readUsageSnapshot } from "./usage.js";
import { sessionCodec } from "./session.js";

function conversation(entries: Record<string, [string, number, number, number, number, number]>) {
  return {
    stats: {
      usage_to_metrics: Object.fromEntries(
        Object.entries(entries).map(([usageId, [model, prompt, completion, cacheRead, cacheWrite, cost]]) => [
          usageId,
          {
            model_name: model,
            accumulated_cost: cost,
            accumulated_token_usage: {
              prompt_tokens: prompt,
              completion_tokens: completion,
              cache_read_tokens: cacheRead,
              cache_write_tokens: cacheWrite,
            },
          },
        ]),
      ),
    },
  };
}

describe("diffUsage", () => {
  it("reports only what this run added, grouped by model", () => {
    const before = readUsageSnapshot(conversation({
      agent: ["anthropic/claude-sonnet-4-5", 1000, 100, 200, 50, 0.1],
      condenser: ["anthropic/claude-haiku-4-5", 0, 0, 0, 0, 0],
    }));
    const after = readUsageSnapshot(conversation({
      agent: ["anthropic/claude-sonnet-4-5", 3000, 400, 1200, 150, 0.4],
      condenser: ["anthropic/claude-haiku-4-5", 500, 50, 0, 0, 0.01],
    }));
    const result = diffUsage(before, after);
    expect(result.usageByModel).toEqual([
      {
        model: "anthropic/claude-sonnet-4-5",
        usage: { inputTokens: 1000, outputTokens: 300, cachedInputTokens: 1000, cacheWriteTokens: 100 },
        costUsd: expect.closeTo(0.3, 6),
      },
      {
        model: "anthropic/claude-haiku-4-5",
        usage: { inputTokens: 500, outputTokens: 50, cachedInputTokens: 0, cacheWriteTokens: 0 },
        costUsd: 0.01,
      },
    ]);
    expect(result.usage).toEqual({ inputTokens: 1500, outputTokens: 350, cachedInputTokens: 1000, cacheWriteTokens: 100 });
    expect(result.costUsd).toBeCloseTo(0.31);
    expect(result.model).toBe("anthropic/claude-sonnet-4-5");
  });

  it("handles missing stats and new LLMs", () => {
    expect(readUsageSnapshot({}).size).toBe(0);
    const result = diffUsage(new Map(), readUsageSnapshot(conversation({ agent: ["openai/gpt-5", 10, 5, 0, 0, 0] })));
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, cacheWriteTokens: 0 });
    expect(result.costUsd).toBe(0);
  });
});

describe("sessionCodec", () => {
  it("round-trips the conversation and accepts a bare session id", () => {
    const params = { conversationId: "c1", serverUrl: "http://127.0.0.1:8000", workingDir: "/w", extra: true };
    expect(sessionCodec.serialize(params)).toEqual({ conversationId: "c1", serverUrl: "http://127.0.0.1:8000", workingDir: "/w" });
    expect(sessionCodec.deserialize({ sessionId: "c2" })).toEqual({ conversationId: "c2" });
    expect(sessionCodec.getDisplayId?.({ conversationId: "c1" })).toBe("c1");
    expect(sessionCodec.deserialize({})).toBeNull();
  });
});
