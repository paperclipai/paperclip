import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { agentHarnessType, type Agent } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { ExternalAgentInviteDialog } from "@/components/new-agent/ExternalAgentInviteDialog";
import { HireFromAwsAgentCoreDialog } from "@/components/aws-agentcore/HireFromAwsAgentCoreDialog";
import { HireFromFoundryDialog } from "@/components/foundry/HireFromFoundryDialog";
import {
  AgentBasicsDialog,
  isCoreProviderAdapter,
  type AgentBasicsStep,
} from "@/components/new-agent/AgentBasicsDialog";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useAwsAgentcoreEnabled } from "@/hooks/useAwsAgentcoreEnabled";
import { useAzureFoundryEnabled } from "@/hooks/useAzureFoundryEnabled";
import { useHarnessPolicy } from "@/hooks/useHarnessPolicy";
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
  const harnessPolicy = useHarnessPolicy();
  const { enabled: azureFoundryEnabled } = useAzureFoundryEnabled();
  const { enabled: awsAgentcoreEnabled } = useAwsAgentcoreEnabled();

  useEffect(() => {
    setBreadcrumbs([
      { label: "Agents", href: "/agents" },
      { label: "New agent" },
    ]);
  }, [setBreadcrumbs]);

  const setupAgentId = params.get("setupAgentId") ?? undefined;
  const createdAgentId = params.get("createdAgentId") ?? undefined;
  const paramAdapterType = params.get("adapterType");
  const paramRunnerProvider = params.get("runnerProvider");
  const paramName = params.get("name") ?? "";
  const [hireFoundry, setHireFoundry] = useState(
    () =>
      paramAdapterType === "azure_foundry" ||
      paramRunnerProvider === "azure_foundry",
  );
  const [hireAwsAgentcore, setHireAwsAgentcore] = useState<{
    open: boolean;
    setupAgentId?: string;
    initialName?: string;
    appearance?: Agent["appearance"];
  }>(() => ({
    open:
      paramAdapterType === "aws_agentcore" ||
      paramRunnerProvider === "aws_agentcore",
    setupAgentId,
    initialName: paramName,
  }));
  const targetAgentId = createdAgentId ?? setupAgentId ?? hireAwsAgentcore.setupAgentId;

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

  const externalPreset = paramAdapterType === "claude_duet" || paramRunnerProvider === "claude_duet" ? "claude_duet"
    : paramAdapterType === "muse" || paramRunnerProvider === "muse" ? "muse" : null;
  if (externalPreset && harnessPolicy.isCloudRunnerProviderAllowed(externalPreset)) {
    return (
      <ExternalAgentInviteDialog
        companyId={selectedCompanyId}
        initialPreset={externalPreset}
        initialMuseName={paramName}
        initialDuetName={paramName}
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

  const effectiveSetupAgentId =
    existingAgent?.id ?? hireAwsAgentcore.setupAgentId ?? setupAgentId;
  const initialAdapter =
    existingHarness || resolveRequestedHarness(paramAdapterType, paramRunnerProvider);
  const initialName =
    existingAgent?.name ?? (hireAwsAgentcore.initialName || paramName);
  const initialStep: AgentBasicsStep =
    existingAgent && existingAgent.metadata?.setupAdapterPending === true && !existingPendingChoice
      ? "adapter"
      : existingAgent && isCoreProviderAdapter(initialAdapter)
        ? "connect"
        : initialName && isCoreProviderAdapter(initialAdapter) && effectiveSetupAgentId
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

  if (hireAwsAgentcore.open && awsAgentcoreEnabled) {
    return (
      <HireFromAwsAgentCoreDialog
        open
        companyId={selectedCompanyId}
        setupAgentId={hireAwsAgentcore.setupAgentId}
        initialName={hireAwsAgentcore.initialName}
        appearance={hireAwsAgentcore.appearance ?? existingAgent?.appearance}
        onClose={() => navigate("/agents/all")}
        onBack={() =>
          setHireAwsAgentcore((prev) => ({
            ...prev,
            open: false,
          }))
        }
        onHired={(agent) => navigate(`${agentUrl(agent)}/runtime`, { replace: true })}
      />
    );
  }

  return (
    <AgentBasicsDialog
      key={`${selectedCompanyId}:${effectiveSetupAgentId ?? "new"}`}
      open
      setupAgentId={effectiveSetupAgentId}
      initialName={initialName}
      initialAdapter={initialAdapter}
      initialStep={initialStep}
      onHireAwsAgentCore={
        awsAgentcoreEnabled
          ? (draft) =>
              setHireAwsAgentcore({
                open: true,
                setupAgentId: draft.setupAgentId,
                initialName: draft.name,
                appearance: draft.appearance,
              })
          : undefined
      }
      onClose={() => navigate("/agents/all")}
      onComplete={(agent) => navigate(`${agentUrl(agent)}/runtime`, { replace: true })}
    />
  );
}
