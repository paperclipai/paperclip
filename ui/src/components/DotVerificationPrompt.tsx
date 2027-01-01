import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { dotInvitationsApi } from "../api/dotInvitations";
import { dotConnectionKey } from "../lib/dot-connection-query";
import { dotTestExpired, dotVerificationPrompt, dotVerificationTarget, type DotVerificationTarget } from "../lib/dot-setup-prompt";
import { cn } from "../lib/utils";
import { AgentSetupPrompt } from "./AgentSetupPrompt";

export function DotVerificationPrompt({ target, align, className }: {
  target: DotVerificationTarget; align?: "end"; className?: string;
}) {
  const client = useQueryClient();
  const [blocked, setBlocked] = useState(false);
  const { companyId, agentId, userId, bindingId, generation } = target;
  return <div className={cn("min-w-0 space-y-2", className)}>
    <AgentSetupPrompt
      label="Copy verification prompt"
      title="Verify task updates"
      description="Send this to your Dot with the connected plugin attached."
      align={align}
      agent={{ name: "Dot", src: "/brands/adapters/openai-dot.svg" }}
      prompt={dotVerificationPrompt(target)}
      validatePrompt={async () => {
        const state = await dotInvitationsApi.connection(companyId, agentId, undefined, true).catch(() => undefined);
        const current = dotVerificationTarget(state, companyId, agentId, userId);
        if (current === "reconnect" || dotTestExpired(state?.binding)) {
          await client.invalidateQueries({ queryKey: dotConnectionKey(companyId, agentId, userId) });
          return false;
        }
        const matches = current !== "operator_required" && current?.bindingId === bindingId && current.generation === generation;
        setBlocked(!matches);
        return matches;
      }}
    />
    {blocked && <p role="status">Couldn’t verify this connection. Refresh the connection before copying.</p>}
  </div>;
}
