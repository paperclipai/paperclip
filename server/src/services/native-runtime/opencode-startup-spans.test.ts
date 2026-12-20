import { describe, expect, it } from "vitest";
import { openCodeStartupPerformanceSpans } from "./native-session-executor.js";

describe("openCodeStartupPerformanceSpans", () => {
  it("projects only opencode.* startup spans under runner.session.startup", () => {
    const result = openCodeStartupPerformanceSpans([
      {
        name: "opencode.prepare_state",
        startedAtMs: 1000,
        endedAtMs: 1004,
        outcome: "ok",
      },
      {
        name: "opencode.prepare_runtime",
        startedAtMs: 1004,
        endedAtMs: 1120,
        outcome: "ok",
      },
      {
        name: "opencode.spawn_and_health",
        startedAtMs: 1120,
        endedAtMs: 2500,
        outcome: "failed",
      },
      {
        name: "provider.model.stream",
        startedAtMs: 2500,
        endedAtMs: 4000,
        outcome: "ok",
      },
    ]);

    expect(result).toEqual([
      {
        name: "opencode.prepare_state",
        parentName: "runner.session.startup",
        startedAtMs: 1000,
        endedAtMs: 1004,
        outcome: "ok",
      },
      {
        name: "opencode.prepare_runtime",
        parentName: "runner.session.startup",
        startedAtMs: 1004,
        endedAtMs: 1120,
        outcome: "ok",
      },
      {
        name: "opencode.spawn_and_health",
        parentName: "runner.session.startup",
        startedAtMs: 1120,
        endedAtMs: 2500,
        outcome: "failed",
      },
    ]);
  });
});
