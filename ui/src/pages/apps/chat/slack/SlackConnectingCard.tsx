import { withBasePath } from "@/lib/base-path";
import { appBasePath } from "@/lib/base-path-boot";
import type { AvatarAgent } from "@/components/AgentAvatar";
import { AgentCharacter } from "@/components/AgentCharacter";
import { Card } from "@/components/ui/card";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";

export function slackConnectingLabel({
  busy,
  needsAuthorization,
  creating,
}: {
  busy: boolean;
  needsAuthorization: boolean;
  creating: boolean;
}) {
  if (busy) return needsAuthorization ? "Opening Slack" : "Connecting";
  if (creating) return "Setting up your Slack app";
  return "Loading Slack";
}

export function SlackConnectingCard({
  agent,
  label,
}: {
  agent?: AvatarAgent | null;
  label: string;
}) {
  return (
    <Card
      role="status"
      aria-live="polite"
      className="relative mx-auto flex w-full max-w-md flex-col items-center gap-6 overflow-hidden px-8 py-10 text-center"
    >
      <span aria-hidden="true" className="slack-connecting-sheen" />
      <span aria-hidden="true" className="slack-connecting-glow" />
      <div className="relative flex items-center justify-center gap-3">
        <div className="relative">
          <span aria-hidden="true" className="slack-connecting-ring" />
          <div className={cn("relative flex size-16 items-center justify-center rounded-2xl border border-border bg-muted/40", ANALYTICS_MASK_CLASS)}>
            <AgentCharacter
              agent={agent}
              size={64}
              state="loading"
              followCursor={false}
              followRotation={false}
              className="size-14"
            />
          </div>
        </div>
        <div aria-hidden="true" className="slack-connecting-track">
          <span className="slack-connecting-rail" />
          <span className="slack-connecting-beam" />
          <span className="relative flex items-center gap-2">
            <span className="slack-connecting-dot" />
            <span className="slack-connecting-dot slack-connecting-dot-2" />
            <span className="slack-connecting-dot slack-connecting-dot-3" />
          </span>
        </div>
        <div className="relative">
          <span aria-hidden="true" className="slack-connecting-ring slack-connecting-ring-delayed" />
          <div className="relative flex size-16 items-center justify-center rounded-2xl border border-border bg-muted/40">
            <img src={withBasePath("/brands/apps/slack.svg", appBasePath)} alt="" aria-hidden="true" className="size-9" />
          </div>
        </div>
      </div>
      <div className="relative w-full min-w-0 space-y-2">
        <h2 className="text-xl font-semibold tracking-tight">
          <span className="shimmer-text">{label}</span>
          <span aria-hidden="true" className="inline-flex">
            <span className="slack-connecting-ellipsis-dot">.</span>
            <span className="slack-connecting-ellipsis-dot slack-connecting-ellipsis-dot-2">.</span>
            <span className="slack-connecting-ellipsis-dot slack-connecting-ellipsis-dot-3">.</span>
          </span>
        </h2>
        <p className="text-xs text-muted-foreground">Please don&apos;t close this window</p>
      </div>
    </Card>
  );
}
