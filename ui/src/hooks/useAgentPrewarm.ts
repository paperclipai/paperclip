import { useEffect, useRef } from "react";
import { agentsApi, type AgentPrewarmSource } from "../api/agents";

export interface UseAgentPrewarmOptions {
  agentId: string | null | undefined;
  companyId?: string | null;
  source: AgentPrewarmSource;
  enabled?: boolean;
}

export function useAgentPrewarm({
  agentId,
  companyId,
  source,
  enabled = true,
}: UseAgentPrewarmOptions): void {
  const lastPrewarmedRef = useRef<{ agentId: string; companyId: string | undefined } | null>(null);

  useEffect(() => {
    const trimmedAgentId = agentId?.trim() ?? "";
    const normalizedCompanyId = companyId?.trim() || undefined;
    if (!enabled || !trimmedAgentId) {
      lastPrewarmedRef.current = null;
      return;
    }

    const previous = lastPrewarmedRef.current;
    if (
      previous !== null &&
      previous.agentId === trimmedAgentId &&
      previous.companyId === normalizedCompanyId
    ) {
      return;
    }

    const previousAgentId =
      previous !== null &&
      previous.agentId !== trimmedAgentId &&
      previous.companyId === normalizedCompanyId
        ? previous.agentId
        : undefined;

    lastPrewarmedRef.current = {
      agentId: trimmedAgentId,
      companyId: normalizedCompanyId,
    };

    void Promise.resolve(
      agentsApi.prewarm?.(
        trimmedAgentId,
        previousAgentId ? { source, previousAgentId } : { source },
        normalizedCompanyId,
      ),
    ).catch(() => undefined);
  }, [agentId, companyId, source, enabled]);
}
