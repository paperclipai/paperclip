import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check } from "lucide-react";
import type { Agent, AgentAppearance } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { aiConnectionsQueryOptions } from "@/lib/ai-connections-query";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { buildNewAgentRuntimeConfig } from "@/lib/new-agent-runtime-config";
import { cn } from "@/lib/utils";
import { AppLogo } from "@/pages/apps/AppLogo";
import {
  buildManagedAiHarnessAdapterConfig,
  findOnboardingAutoAssignManagedHarness,
  isManagedPluginConnection,
  listManagedAiHarnesses,
  managedAiHarnessBinding,
  type ManagedAiHarnessOption,
} from "../ai-connections/managed-harness";

export function useManagedAiHarnessChoices({
  companyId,
  open,
  availableBaseHarnesses,
}: {
  companyId: string | null | undefined;
  open: boolean;
  availableBaseHarnesses: readonly string[];
}): ManagedAiHarnessOption[] {
  const aiConnectionsQuery = useQuery(
    aiConnectionsQueryOptions(companyId, { enabled: open }),
  );
  return useMemo(() => {
    const allowed = new Set(availableBaseHarnesses);
    return listManagedAiHarnesses(aiConnectionsQuery.data?.pluginProviders, allowed);
  }, [aiConnectionsQuery.data?.pluginProviders, availableBaseHarnesses]);
}

export function useOnboardingAutoAssignManagedHarness({
  companyId,
  open,
  availableBaseHarnesses,
  excludeAgentId,
  otherCompaniesExist = false,
}: {
  companyId: string | null | undefined;
  open: boolean;
  availableBaseHarnesses: readonly string[];
  excludeAgentId?: string | null;
  otherCompaniesExist?: boolean;
}): {
  harness: ManagedAiHarnessOption | null;
  hasUserAiConnection: boolean;
  hasExistingAgents: boolean;
  isLoading: boolean;
} {
  const aiConnectionsQuery = useQuery(
    aiConnectionsQueryOptions(companyId, { enabled: open && !otherCompaniesExist }),
  );
  const agentsQuery = useQuery({
    ...companyAgentsQuery(companyId ?? ""),
    enabled: open && Boolean(companyId) && !otherCompaniesExist,
  });
  const isLoading =
    Boolean(companyId) &&
    open &&
    !otherCompaniesExist &&
    (aiConnectionsQuery.isPending || agentsQuery.isPending);
  return useMemo(() => {
    const pluginProviders = aiConnectionsQuery.data?.pluginProviders;
    const connections = aiConnectionsQuery.data?.connections ?? [];
    const hasUserAiConnection = connections.some(
      (connection) =>
        connection.status === "connected" &&
        !isManagedPluginConnection(connection, pluginProviders),
    );
    const agentsResolved = !otherCompaniesExist && agentsQuery.isSuccess;
    const hasExistingAgents =
      otherCompaniesExist ||
      !agentsResolved ||
      agentsQuery.data.some(
        (agent) =>
          agent.id !== excludeAgentId &&
          agent.status !== "terminated" &&
          agent.pauseReason !== "setup",
      );
    const allowed = new Set(availableBaseHarnesses);
    const harness = hasExistingAgents
      ? null
      : findOnboardingAutoAssignManagedHarness(pluginProviders, allowed);
    return { harness, hasUserAiConnection, hasExistingAgents, isLoading };
  }, [
    aiConnectionsQuery.data?.connections,
    aiConnectionsQuery.data?.pluginProviders,
    agentsQuery.data,
    agentsQuery.isSuccess,
    availableBaseHarnesses,
    excludeAgentId,
    isLoading,
    otherCompaniesExist,
  ]);
}

export function ManagedAiHarnessTiles({
  harnesses,
  selectedChoice,
  disabled,
  onSelect,
}: {
  harnesses: readonly ManagedAiHarnessOption[];
  selectedChoice: string;
  disabled: boolean;
  onSelect: (choiceId: string) => void;
}) {
  return (
    <>
      {harnesses.map((managed) => (
        <label key={managed.choiceId} className="relative cursor-pointer">
          <input
            type="radio"
            disabled={disabled}
            name="new-agent-adapter"
            value={managed.choiceId}
            checked={selectedChoice === managed.choiceId}
            onChange={() => onSelect(managed.choiceId)}
            className="peer sr-only"
          />
          <span
            className={cn(
              "flex h-full flex-col items-center gap-2 rounded-lg border px-3 py-4 text-center peer-focus-visible:ring-2 peer-focus-visible:ring-ring hover:bg-accent/40",
              selectedChoice === managed.choiceId
                ? "border-foreground/40 bg-accent"
                : "border-border bg-card",
            )}
          >
            <AppLogo
              name={managed.label}
              brandKey={managed.slug}
              logoUrl={managed.logoUrl}
              darkLogoUrl={managed.darkLogoUrl}
              size={24}
              compact
            />
            <span className="text-sm font-medium">{managed.label}</span>
            {selectedChoice === managed.choiceId && (
              <Check className="absolute right-2 top-2 size-3.5" />
            )}
          </span>
        </label>
      ))}
    </>
  );
}

export async function hireManagedAiHarnessAgent({
  companyId,
  draft,
  name,
  appearance,
  managedHarness,
}: {
  companyId: string;
  draft: Agent;
  name: string;
  appearance: AgentAppearance;
  managedHarness: ManagedAiHarnessOption;
}): Promise<Agent> {
  const hired = await agentsApi.hire(companyId, {
    setupAgentId: draft.id,
    name: name.trim() || draft.name,
    appearance,
    role: draft.role,
    ...(draft.reportsTo ? { reportsTo: draft.reportsTo } : {}),
    adapterType: managedHarness.baseHarness,
    adapterConfig: buildManagedAiHarnessAdapterConfig(managedHarness),
    runtimeConfig: {
      ...buildNewAgentRuntimeConfig({ heartbeatEnabled: false }),
      aiConnection: managedAiHarnessBinding(managedHarness),
    },
  });
  return hired.agent;
}
