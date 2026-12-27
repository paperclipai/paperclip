import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ONBOARDING_CONNECTION_TEST_TIMEOUT_MS,
  resolveOnboardingRunner,
  resolveOnboardingUpdateRunner,
  runOnboardingConnectionTest,
} from "./onboarding-connection-test";

describe("resolveOnboardingRunner", () => {
  it("omits legacy runner inheritance when testing or saving a saved Claude agent on a plugin environment", () => {
    expect(resolveOnboardingRunner({
      runner: "auto",
      existingAgent: { adapterType: "claude_local", adapterConfig: {} },
      adapterType: "claude_local",
      environmentDriver: "plugin",
    })).toBe("auto");
  });

  it("omits legacy runner inheritance when testing or saving a saved Codex agent on a plugin environment", () => {
    expect(resolveOnboardingRunner({
      runner: "auto",
      existingAgent: { adapterType: "codex_local", adapterConfig: {} },
      adapterType: "codex_local",
      environmentDriver: "plugin",
    })).toBe("auto");
  });

  it("preserves legacy runner inheritance for a saved Claude agent on sandbox/local environments", () => {
    expect(resolveOnboardingRunner({
      runner: "auto",
      existingAgent: { adapterType: "claude_local", adapterConfig: {} },
      adapterType: "claude_local",
      environmentDriver: "sandbox",
    })).toBe("legacy");
  });

  it("preserves an explicit runner override regardless of environment driver", () => {
    expect(resolveOnboardingRunner({
      runner: "legacy",
      existingAgent: { adapterType: "claude_local", adapterConfig: {} },
      adapterType: "claude_local",
      environmentDriver: "plugin",
    })).toBe("legacy");
  });
});

describe("resolveOnboardingUpdateRunner", () => {
  it("emits runner: auto instead of legacy when saving a saved Claude agent on a plugin environment", () => {
    expect(resolveOnboardingUpdateRunner({
      runner: "auto",
      existingAgent: { adapterType: "claude_local", adapterConfig: {} },
      adapterType: "claude_local",
      environmentDriver: "plugin",
    })).toBe("auto");
  });

  it("preserves runner: legacy when saving a saved Claude agent on a sandbox environment", () => {
    expect(resolveOnboardingUpdateRunner({
      runner: "auto",
      existingAgent: { adapterType: "claude_local", adapterConfig: {} },
      adapterType: "claude_local",
      environmentDriver: "sandbox",
    })).toBe("legacy");
  });

  it("omits runner when no saved legacy agent needs upgrading on auto", () => {
    expect(resolveOnboardingUpdateRunner({
      runner: "auto",
      existingAgent: null,
      adapterType: "claude_local",
      environmentDriver: "plugin",
    })).toBeUndefined();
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
