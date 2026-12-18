import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ONBOARDING_CONNECTION_TEST_TIMEOUT_MS,
  resolveOnboardingTestRunner,
  runOnboardingConnectionTest,
} from "./onboarding-connection-test";

describe("resolveOnboardingTestRunner", () => {
  it("omits legacy runner inheritance when testing a saved Claude agent on a plugin environment", () => {
    expect(resolveOnboardingTestRunner({
      runner: "auto",
      existingAgent: { adapterType: "claude_local", adapterConfig: {} },
      adapterType: "claude_local",
      environmentDriver: "plugin",
    })).toBe("auto");
  });

  it("preserves legacy runner inheritance for a saved Claude agent on sandbox/local environments", () => {
    expect(resolveOnboardingTestRunner({
      runner: "auto",
      existingAgent: { adapterType: "claude_local", adapterConfig: {} },
      adapterType: "claude_local",
      environmentDriver: "sandbox",
    })).toBe("legacy");
  });

  it("preserves an explicit runner override regardless of environment driver", () => {
    expect(resolveOnboardingTestRunner({
      runner: "legacy",
      existingAgent: { adapterType: "claude_local", adapterConfig: {} },
      adapterType: "claude_local",
      environmentDriver: "plugin",
    })).toBe("legacy");
  });
});

describe("onboarding connection test deadline", () => {
  afterEach(() => vi.useRealTimers());

  it("bounds an unresponsive check and aborts its requests", async () => {
    vi.useFakeTimers();
    let signal!: AbortSignal;
    const result = runOnboardingConnectionTest(async current => {
      signal = current;
      return new Promise(() => {});
    });
    const failed = expect(result).rejects.toThrow("The connection test took too long. Try connecting again.");
    await vi.advanceTimersByTimeAsync(ONBOARDING_CONNECTION_TEST_TIMEOUT_MS);
    await failed;
    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the deadline after success and preserves genuine failures", async () => {
    vi.useFakeTimers();
    await expect(runOnboardingConnectionTest(async () => "ready")).resolves.toBe("ready");
    const failure = new Error("Paperclip is temporarily unavailable.");
    await expect(runOnboardingConnectionTest(async () => { throw failure; })).rejects.toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
  });
});
