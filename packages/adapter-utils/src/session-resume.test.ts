import { describe, expect, it } from "vitest";
import type { AdapterExecutionTarget } from "./execution-target.js";
import { adapterExecutionTargetSessionIdentity } from "./execution-target.js";
import { decideSavedSessionResume } from "./session-resume.js";

const sandbox = (leaseId: string): AdapterExecutionTarget => ({
  kind: "remote",
  transport: "sandbox",
  providerKey: "provider",
  environmentId: "env-1",
  leaseId,
  remoteCwd: "/work/repo",
});

const decide = (
  runtime: { sessionId?: string | null; sessionParams?: Record<string, unknown> | null },
  executionCwd = "/work/repo",
  executionTarget: AdapterExecutionTarget | null = null,
) =>
  decideSavedSessionResume({
    runtime: { sessionId: runtime.sessionId ?? null, sessionParams: runtime.sessionParams ?? null },
    executionCwd,
    executionTarget,
    adapterLabel: "Copilot",
  });

describe("decideSavedSessionResume", () => {
  it("starts fresh without a notice when nothing was saved", () => {
    expect(decide({})).toEqual({ sessionId: null, notice: null });
  });

  it("resumes a session saved for the same directory", () => {
    expect(decide({ sessionParams: { sessionId: "s1", cwd: "/work/repo" } })).toEqual({
      sessionId: "s1",
      notice: null,
    });
  });

  it("falls back to the legacy session id and resumes sessions saved without a cwd", () => {
    expect(decide({ sessionId: "legacy" }).sessionId).toBe("legacy");
  });

  it("refuses a session saved for another directory and says so", () => {
    const decision = decide({ sessionParams: { sessionId: "s1", cwd: "/other" } });

    expect(decision.sessionId).toBeNull();
    expect(decision.notice).toBe(
      '[paperclip] Copilot session "s1" was saved for cwd "/other" and will not be resumed in "/work/repo".\n',
    );
  });

  it("refuses a session whose remote identity no longer matches", () => {
    const saved = adapterExecutionTargetSessionIdentity(sandbox("lease-1"));
    const decision = decide({ sessionParams: { sessionId: "s1", cwd: "/work/repo", remoteExecution: saved } }, "/work/repo", sandbox("lease-2"));

    expect(decision.sessionId).toBeNull();
    expect(decision.notice).toContain("does not match the current execution target");
  });

  it("resumes a session on the same remote identity", () => {
    const saved = adapterExecutionTargetSessionIdentity(sandbox("lease-1"));

    expect(
      decide({ sessionParams: { sessionId: "s1", cwd: "/work/repo", remoteExecution: saved } }, "/work/repo", sandbox("lease-1"))
        .sessionId,
    ).toBe("s1");
  });

  it("does not carry a remote session over to a local run", () => {
    const saved = adapterExecutionTargetSessionIdentity(sandbox("lease-1"));

    expect(decide({ sessionParams: { sessionId: "s1", remoteExecution: saved } }).sessionId).toBeNull();
  });
});
