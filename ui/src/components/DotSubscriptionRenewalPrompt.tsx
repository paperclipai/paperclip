import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAccountIdentity } from "../api/companies-query";
import { dotInvitationsApi } from "../api/dotInvitations";
import { dotConnectionKey } from "../lib/dot-connection-query";
import { dotSubscriptionRenewalPrompt, dotSubscriptionRenewalTarget, type DotVerificationTarget } from "../lib/dot-setup-prompt";
import { AgentSetupPrompt } from "./AgentSetupPrompt";

export function DotSubscriptionRenewalPrompt({ target, align }: { target: DotVerificationTarget; align?: "end" }) {
  const client = useQueryClient();
  const identity = useAccountIdentity();
  const [blocked, setBlocked] = useState(false);
  const { companyId, agentId, userId, bindingId, generation } = target;
  const currentOperator = identity.current && identity.userId === userId;
  const operator = useRef(currentOperator);
  operator.current = currentOperator;
  if (!currentOperator) return null;

  return <div className="min-w-0 space-y-2">
    <AgentSetupPrompt
      label="Copy renewal prompt"
      title="Restore Dot task updates"
      description="Send this in the Dot conversation with your existing Paperclip plugin attached."
      align={align}
      agent={{ name: "Dot", src: "/brands/adapters/openai-dot.svg" }}
      prompt={dotSubscriptionRenewalPrompt(target)}
      validatePrompt={async () => {
        const state = await dotInvitationsApi.connection(companyId, agentId, undefined, true).catch(() => undefined);
        const current = dotSubscriptionRenewalTarget(state, companyId, agentId, userId);
        const matches = operator.current && current?.bindingId === bindingId && current.generation === generation;
        setBlocked(!matches);
        if (!matches) void client.invalidateQueries({ queryKey: dotConnectionKey(companyId, agentId, userId) });
        return matches;
      }}
    />
    {blocked && <p role="status" className="text-sm text-muted-foreground">Couldn’t verify this Dot for renewal. Check the connection and try again.</p>}
  </div>;
}
