import { NativeEnvironmentProbeInterruptedError, providerFailureFromError } from "../../vendor/paperclip-runner/index.js";
import type { AdapterEnvironmentCheck } from "@paperclipai/adapter-utils";

export const RUNNER_PROBE_INTERRUPTED_CODE = "runner_hello_probe_interrupted";

export function setupProbeFailure(error: unknown): AdapterEnvironmentCheck {
  const failure = providerFailureFromError(error);
  const messages = {
    model_unavailable: "Your account does not have access to the selected model.",
    authentication: "Your sign-in could not be verified. Please sign in again.",
    permission: "Your account does not have permission to make this request.",
    quota_exhausted: "Your account has no usage remaining. Check your plan's limits or available credits.",
    rate_limit: "Your account is temporarily rate limited. Please wait before trying again.",
    overloaded: "The provider is temporarily unavailable. Please try again shortly.",
    timeout: "The provider did not respond in time. Please try again.",
  };
  if (failure && failure.category in messages) {
    const category = failure.category as keyof typeof messages;
    return { code: `runner_hello_probe_${category === "authentication" ? "auth_required" : category}`,
      level: "error", message: messages[category] };
  }
  // The Runner process itself ended during the test. That says nothing about the account.
  if (error instanceof NativeEnvironmentProbeInterruptedError) {
    return { code: RUNNER_PROBE_INTERRUPTED_CODE, level: "error", retryable: true,
      message: "The test stopped before it finished. Your account was not checked. Please try again." };
  }
  return { code: "runner_hello_probe_failed", level: "error",
    message: "Paperclip could not verify your account. Please try again." };
}
