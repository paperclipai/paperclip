import { expect, it } from "vitest";
import { NativeEnvironmentProbeInterruptedError } from "../../vendor/paperclip-runner/index.js";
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
  const check = setupProbeFailure(new NativeEnvironmentProbeInterruptedError(new Error("runnerd exited unexpectedly: private output")));
  expect(check).toMatchObject({ code: "runner_hello_probe_interrupted", level: "error", retryable: true });
  expect(JSON.stringify(check)).not.toContain("private output");
});
it("keeps a provider's own answer when the Runner ended after it", () => {
  const providerFailure = { schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "turn", category: "authentication",
    retryability: "requires_action", message: "sign in" };
  expect(setupProbeFailure(new NativeEnvironmentProbeInterruptedError(Object.assign(new Error("failed"), { providerFailure }))))
    .toMatchObject({ code: "runner_hello_probe_auth_required" });
});
it("preserves safe structured diagnostic fields in detail while omitting secrets and URLs", () => {
  const providerFailure = {
    schema: "paperclip.provider-failure.v1",
    provider: "anthropic",
    phase: "turn",
    category: "permission",
    httpStatus: 403,
    providerCode: "permission_denied",
    retryability: "requires_action",
    message: "Forbidden for https://internal.example with sk-ant-secret12345678",
  };
  const check = setupProbeFailure(
    Object.assign(new Error(providerFailure.message), { providerFailure }),
    { model: "claude-sonnet-4-6" },
  );
  expect(check).toMatchObject({
    code: "runner_hello_probe_permission",
    level: "error",
    detail: "category=permission, httpStatus=403, providerCode=permission_denied, model=claude-sonnet-4-6",
  });
  expect(JSON.stringify(check)).not.toMatch(/internal\.example|sk-ant-secret12345678|Forbidden/);
});
it("drops unsafe providerCode and model tokens from detail", () => {
  const providerFailure = {
    schema: "paperclip.provider-failure.v1",
    provider: "anthropic",
    phase: "turn",
    category: "quota_exhausted",
    httpStatus: 402,
    providerCode: "https://internal.example/quota",
    retryability: "requires_action",
    message: "quota exceeded",
  };
  const check = setupProbeFailure(
    Object.assign(new Error("quota exceeded"), { providerFailure }),
    { model: "sk-ant-secret12345678" },
  );
  expect(check).toMatchObject({
    code: "runner_hello_probe_quota_exhausted",
    level: "error",
    detail: "category=quota_exhausted, httpStatus=402",
  });
  expect(JSON.stringify(check)).not.toMatch(/internal\.example|sk-ant-secret12345678/);
});
