import { expect, it } from "vitest";
import { setupProbeFailure } from "./setup-probe-failure.js";

it.each(["model_unavailable", "authentication", "permission", "quota_exhausted", "rate_limit", "overloaded", "timeout"])(
  "preserves the actionable %s category without exposing provider diagnostics", category => {
    const failure = { schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "turn", category,
      retryability: "requires_action", message: "private account at https://internal.example credential=fixture-secret" };
    const error = Object.assign(new Error(failure.message), { providerFailure: failure });
    const check = setupProbeFailure(new Error("wrapped", { cause: error }));
    expect(check).toMatchObject({ code: `runner_hello_probe_${category === "authentication" ? "auth_required" : category}`, level: "error" });
    expect(JSON.stringify(check)).not.toMatch(/internal\.example|fixture-secret|private account/);
    expect(check.message).not.toMatch(/another subscription|change provider|reconnect|saved credentials/i);
  },
);
it("does not infer plan restrictions from arbitrary errors", () => {
  expect(setupProbeFailure(new Error("model_not_found https://private.example")))
    .toMatchObject({ code: "runner_hello_probe_failed" });
});
it("calls a test whose Runner ended early interrupted, not a failed account", () => {
  const check = setupProbeFailure(new Error("turn start failed", {
    cause: new Error("native_runner_process_exited: runnerd exited unexpectedly with code 1: private output") }));
  expect(check).toMatchObject({ code: "runner_hello_probe_interrupted", level: "error", retryable: true });
  expect(check.message).not.toContain("private output");
});
