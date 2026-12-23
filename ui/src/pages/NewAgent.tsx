import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { agentHarnessType } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { ExternalAgentInviteDialog } from "@/components/new-agent/ExternalAgentInviteDialog";
import { HireFromFoundryDialog } from "@/components/foundry/HireFromFoundryDialog";
import {
  AgentBasicsDialog,
  isCoreProviderAdapter,
  type AgentBasicsStep,
} from "@/components/new-agent/AgentBasicsDialog";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useAzureFoundryEnabled } from "@/hooks/useAzureFoundryEnabled";
import { useCloudHarnessPolicy } from "@/hooks/useCloudHarnessPolicy";
import { useCloudInstance } from "@/hooks/useCloudInstance";
import { pendingAgentSetupChoice } from "@/lib/agent-setup-choice";
import { queryKeys } from "@/lib/queryKeys";
import { useNavigate, useSearchParams } from "@/lib/router";
import { agentUrl } from "@/lib/utils";

const RUNNER_PROVIDER_TO_HARNESS: Record<string, string> = {
  codex: "codex_local",
  claude: "claude_local",
  grok: "grok_local",
  antigravity: "antigravity_runtime",
  copilot: "copilot_runtime",
  kimi: "kimi_runtime",
  opencode: "opencode_local",
  pi: "pi_local",
  cursor_cloud: "cursor_cloud",
  openai_dot: "openai_dot",
};

function resolveRequestedHarness(adapterType: string | null, runnerProvider: string | null): string {
  if (adapterType === "paperclip_runner") {
    return RUNNER_PROVIDER_TO_HARNESS[runnerProvider ?? "codex"] ?? "codex_local";
  }
  return adapterType ?? "";
}

export function NewAgent() {
  const { setBreadcrumbs } = useBreadcrumbs();
  const { selectedCompanyId } = useCompany();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const cloud = Boolean(useCloudInstance());
  const harnessPolicy = useCloudHarnessPolicy();
  const { enabled: azureFoundryEnabled } = useAzureFoundryEnabled();

  useEffect(() => {
    setBreadcrumbs([
      { label: "Agents", href: "/agents" },
      { label: "New agent" },
    ]);
  }, [setBreadcrumbs]);

  const setupAgentId = params.get("setupAgentId") ?? undefined;
  const createdAgentId = params.get("createdAgentId") ?? undefined;
  const targetAgentId = createdAgentId ?? setupAgentId;
  const paramAdapterType = params.get("adapterType");
  const paramRunnerProvider = params.get("runnerProvider");
  const paramName = params.get("name") ?? "";
  const [hireFoundry, setHireFoundry] = useState(
    () =>
      paramAdapterType === "azure_foundry" ||
      paramRunnerProvider === "azure_foundry",
  );

  const existingQuery = useQuery({
    queryKey: queryKeys.agents.detail(targetAgentId ?? "new"),
    queryFn: () => agentsApi.get(targetAgentId!, selectedCompanyId!),
    enabled: Boolean(selectedCompanyId) && Boolean(targetAgentId),
  });
  const existingAgent =
    existingQuery.data?.companyId === selectedCompanyId ? existingQuery.data : null;

  const existingPendingChoice = pendingAgentSetupChoice(existingAgent);
  const existingHarness = existingPendingChoice
    ? resolveRequestedHarness(existingPendingChoice.adapterType, existingPendingChoice.runnerProvider)
    : existingAgent && existingAgent.metadata?.setupAdapterPending !== true
      ? agentHarnessType(existingAgent.adapterType, existingAgent.adapterConfig)
      : "";

  const shouldRedirectToRuntime = Boolean(
    existingAgent &&
      (existingAgent.pauseReason !== "setup" ||
        (existingAgent.metadata?.setupAdapterPending !== true &&
          !existingPendingChoice &&
          !isCoreProviderAdapter(existingHarness))),
  );

  useEffect(() => {
    if (!shouldRedirectToRuntime || !existingAgent) return;
    navigate(`${agentUrl(existingAgent)}/runtime`, { replace: true });
  }, [existingAgent, navigate, shouldRedirectToRuntime]);

  if (!selectedCompanyId) {
    return (
      <p className="text-sm text-muted-foreground">
        Select an organization to create an agent.
      </p>
    );
  }

  if (
    (!cloud || harnessPolicy.isCloudRunnerProviderAllowed("muse")) &&
    (paramAdapterType === "muse" || paramRunnerProvider === "muse")
  ) {
    return (
      <ExternalAgentInviteDialog
        companyId={selectedCompanyId}
        initialPreset="muse"
        initialMuseName={paramName}
        onClose={() => navigate("/agents/all")}
        onBack={() => navigate("/agents/all")}
      />
    );
  }

  if (targetAgentId && existingQuery.isPending) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Loading agent setup…
      </p>
    );
  }

  if (shouldRedirectToRuntime) {
    return null;
  }

  const initialAdapter =
    existingHarness || resolveRequestedHarness(paramAdapterType, paramRunnerProvider);
  const initialName = existingAgent?.name ?? paramName;
  const initialStep: AgentBasicsStep =
    existingAgent && existingAgent.metadata?.setupAdapterPending === true && !existingPendingChoice
      ? "adapter"
      : existingAgent && isCoreProviderAdapter(initialAdapter)
        ? "connect"
        : initialName && isCoreProviderAdapter(initialAdapter) && setupAgentId
          ? "connect"
          : initialName
            ? "adapter"
            : "name";

  if (hireFoundry && azureFoundryEnabled) {
    return (
      <HireFromFoundryDialog
        open
        companyId={selectedCompanyId}
        onClose={() => navigate("/agents/all")}
        onBack={() => setHireFoundry(false)}
        onHired={(agent) => navigate(`${agentUrl(agent)}/runtime`, { replace: true })}
      />
    );
  }

  return (
    <AgentBasicsDialog
      key={`${selectedCompanyId}:${setupAgentId ?? "new"}`}
      open
      setupAgentId={existingAgent?.id ?? setupAgentId}
      initialName={initialName}
      initialAdapter={initialAdapter}
      initialStep={initialStep}
      onHireFoundry={azureFoundryEnabled ? () => setHireFoundry(true) : undefined}
      onClose={() => navigate("/agents/all")}
      onComplete={(agent) => navigate(`${agentUrl(agent)}/runtime`, { replace: true })}
    />
  );
}
