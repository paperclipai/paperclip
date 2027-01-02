import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAccountIdentity } from "../api/companies-query";
import { dotInvitationsApi } from "../api/dotInvitations";
import { dotConnectionKey } from "../lib/dot-connection-query";
import {
  dotManualSetupPrompt, dotSubscriptionRenewalPrompt, dotSubscriptionRenewalTarget, dotTestExpired,
  dotVerificationPrompt, dotVerificationTarget, type DotVerificationTarget,
} from "../lib/dot-setup-prompt";
import { cn } from "../lib/utils";
import { AgentSetupPrompt } from "./AgentSetupPrompt";

export function DotConnectionPrompt({ purpose, target, align, className }: {
  purpose: "verify" | "renew" | "manual-setup";
  target: DotVerificationTarget;
  align?: "end";
  className?: string;
}) {
  const client = useQueryClient();
  const identity = useAccountIdentity();
  const [blocked, setBlocked] = useState(false);
  const { companyId, agentId, userId, bindingId, generation } = target;
  const currentOperator = identity.current && identity.userId === userId;
  const operator = useRef(currentOperator);
  operator.current = currentOperator;
  if (!currentOperator) return null;

  const renewal = purpose === "renew";
  const manualSetup = purpose === "manual-setup";
  return <div className={cn("min-w-0 space-y-2", className)}>
    <AgentSetupPrompt
      label={renewal ? "Copy renewal prompt" : manualSetup ? "Copy manual setup prompt" : "Copy verification prompt"}
      title={renewal ? "Restore Dot task updates" : manualSetup ? "Finish setup in Dot" : "Verify task updates"}
      description="Send this to your Dot with the connected plugin attached."
      align={align}
      agent={{ name: "Dot", src: "/brands/adapters/openai-dot.svg" }}
      prompt={renewal ? dotSubscriptionRenewalPrompt(target) : manualSetup ? dotManualSetupPrompt(target) : dotVerificationPrompt(target)}
      validatePrompt={async () => {
        const state = await dotInvitationsApi.connection(companyId, agentId, undefined, true).catch(() => undefined);
        const current = renewal ? dotSubscriptionRenewalTarget(state, companyId, agentId, userId)
          : dotVerificationTarget(state, companyId, agentId, userId);
        const queryKey = dotConnectionKey(companyId, agentId, userId);
        if (current === "reconnect" || (!renewal && dotTestExpired(state?.binding))) {
          await client.invalidateQueries({ queryKey });
          return false;
        }
        const matches = operator.current && current !== "operator_required"
          && current?.bindingId === bindingId && current.generation === generation;
        setBlocked(!matches);
        if (renewal && !matches) void client.invalidateQueries({ queryKey });
        return matches;
      }}
    />
    {blocked && <p role="status" className="text-sm text-muted-foreground">Couldn’t verify this connection. Refresh the connection before copying.</p>}
  </div>;
}
