import { useState } from "react";
import type { Agent } from "@paperclipai/shared";
import { useCompany } from "../context/CompanyContext";
import { ExternalAgentInviteDialog } from "./new-agent/ExternalAgentInviteDialog";
import { HireFromAwsAgentCoreDialog } from "./aws-agentcore/HireFromAwsAgentCoreDialog";
import { useAwsAgentcoreEnabled } from "@/hooks/useAwsAgentcoreEnabled";
import { useNavigate } from "@/lib/router";
import { useDialog } from "../context/DialogContext";
import { agentUrl } from "../lib/utils";
import { AgentBasicsDialog } from "./new-agent/AgentBasicsDialog";

export function NewAgentDialog() {
  const { newAgentOpen, closeNewAgent } = useDialog();
  const { selectedCompanyId } = useCompany();
  if (!newAgentOpen) return null;
  return (
    <NewAgentDialogContent
      key={selectedCompanyId}
      companyId={selectedCompanyId}
      onClose={closeNewAgent}
    />
  );
}

function NewAgentDialogContent({
  companyId,
  onClose,
}: {
  companyId: string | null;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const { enabled: awsAgentcoreEnabled } = useAwsAgentcoreEnabled();
  const [invite, setInvite] = useState(false);
  const [hireAwsAgentcore, setHireAwsAgentcore] = useState<{
    open: boolean;
    setupAgentId?: string;
    initialName?: string;
    appearance?: Agent["appearance"];
  }>({ open: false });

  if (invite && companyId) {
    return (
      <ExternalAgentInviteDialog
        companyId={companyId}
        onClose={onClose}
        onBack={() => setInvite(false)}
      />
    );
  }
  if (hireAwsAgentcore.open && companyId && awsAgentcoreEnabled) {
    return (
      <HireFromAwsAgentCoreDialog
        open
        companyId={companyId}
        setupAgentId={hireAwsAgentcore.setupAgentId}
        initialName={hireAwsAgentcore.initialName}
        appearance={hireAwsAgentcore.appearance}
        onClose={onClose}
        onBack={() =>
          setHireAwsAgentcore((prev) => ({
            ...prev,
            open: false,
          }))
        }
        onHired={(agent) => {
          onClose();
          navigate(`${agentUrl(agent)}/runtime`);
        }}
      />
    );
  }
  return (
    <AgentBasicsDialog
      key={`${companyId ?? "none"}:${hireAwsAgentcore.setupAgentId ?? "new"}`}
      open
      setupAgentId={hireAwsAgentcore.setupAgentId}
      initialName={hireAwsAgentcore.initialName}
      initialStep={hireAwsAgentcore.initialName ? "adapter" : "name"}
      onClose={onClose}
      onInvite={companyId ? () => setInvite(true) : undefined}
      onHireAwsAgentCore={
        companyId && awsAgentcoreEnabled
          ? (draft) =>
              setHireAwsAgentcore({
                open: true,
                setupAgentId: draft.setupAgentId,
                initialName: draft.name,
                appearance: draft.appearance,
              })
          : undefined
      }
      onComplete={(agent) => {
        onClose();
        navigate(`${agentUrl(agent)}/runtime`);
      }}
    />
  );
}
