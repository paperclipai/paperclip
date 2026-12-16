import type { ReactNode } from "react";
import type { ProviderFailure } from "@paperclipai/shared";
import type { BannerTone } from "@/lib/status-colors";
import { InlineBanner } from "./InlineBanner";

const labels: Record<ProviderFailure["category"], string> = {
  rate_limit: "Rate limit reached", quota_exhausted: "Usage allowance exhausted",
  authentication: "Sign-in required", permission: "Access denied",
  model_unavailable: "Model unavailable", invalid_request: "Request rejected",
  overloaded: "Provider at capacity", timeout: "Provider timed out", unknown: "Provider error",
};

export function ProviderFailureNotice({
  failure,
  tone = "danger",
  retryingAutomatically = false,
  actions,
  children,
  className,
}: {
  failure: ProviderFailure;
  tone?: BannerTone;
  retryingAutomatically?: boolean;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  const provider = ({ anthropic: "Claude", openai: "OpenAI", antigravity: "Google Antigravity", google: "Google", sandbox: "Sandbox provider" } as Record<string, string>)[failure.provider] ?? failure.provider;
  return (
    <InlineBanner tone={tone} title={`${provider}: ${labels[failure.category]}`} actions={actions} className={className}>
      <div className="flex flex-col gap-2">
        <p className="whitespace-pre-wrap break-words">{failure.message}</p>
        {!retryingAutomatically ? (
          <p className="text-xs text-muted-foreground">
            {/* Provider codes and HTTP statuses stay in the run's diagnostics, not in front of people. */}
            {failure.phase === "startup" ? "Failed before work started" : "Failed during work"}
          </p>
        ) : null}
        {!retryingAutomatically && failure.requestId ? (
          <p className="font-mono text-xs text-muted-foreground">Request: {failure.requestId}</p>
        ) : null}
        {children}
      </div>
    </InlineBanner>
  );
}
