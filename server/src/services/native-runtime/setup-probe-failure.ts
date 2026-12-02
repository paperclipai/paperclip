import { providerFailureFromError } from "../../vendor/paperclip-runner/index.js";
import type { AdapterEnvironmentCheck } from "@paperclipai/adapter-utils";

export function setupProbeFailure(error: unknown): AdapterEnvironmentCheck {
  const failure = providerFailureFromError(error);
  const messages = {
    model_unavailable: "This subscription cannot use the selected model. Use another subscription or change provider.",
    authentication: "This subscription needs a new sign-in. Reconnect it or use another subscription.",
    permission: "This account does not permit this request. Use another subscription or change provider.",
    quota_exhausted: "This subscription has no usage allowance available. Wait for its allowance to reset or use another subscription.",
    rate_limit: "This subscription is temporarily rate limited. Try again later or use another subscription.",
    overloaded: "The provider is temporarily unavailable. Try again shortly or change provider.",
    timeout: "The provider did not respond in time. Try again or change provider.",
  };
  if (failure && failure.category in messages) {
    const category = failure.category as keyof typeof messages;
    return { code: `runner_hello_probe_${category === "authentication" ? "auth_required" : category}`,
      level: "error", message: messages[category] };
  }
  return { code: "runner_hello_probe_failed", level: "error",
    message: "Paperclip could not verify this connection. Try again, use another subscription, or change provider." };
}
