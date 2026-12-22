import { useState } from "react";
import { useCompany } from "../context/CompanyContext";
import { ExternalAgentInviteDialog } from "./new-agent/ExternalAgentInviteDialog";
import { HireFromFoundryDialog } from "./foundry/HireFromFoundryDialog";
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
  const [invite, setInvite] = useState(false);
  const [hireFoundry, setHireFoundry] = useState(false);
  if (hireFoundry && companyId) {
    return (
      <HireFromFoundryDialog
        open
        companyId={companyId}
        onClose={onClose}
        onBack={() => setHireFoundry(false)}
        onHired={(agent) => {
          onClose();
          navigate(`${agentUrl(agent)}/runtime`);
        }}
      />
    );
  }
  if (invite && companyId) {
    return (
      <ExternalAgentInviteDialog
        companyId={companyId}
        onClose={onClose}
        onBack={() => setInvite(false)}
      />
    );
  }
  return (
    <AgentBasicsDialog
      open
      onClose={onClose}
      onInvite={companyId ? () => setInvite(true) : undefined}
      onHireFoundry={companyId ? () => setHireFoundry(true) : undefined}
      onComplete={(agent) => {
        onClose();
        navigate(`${agentUrl(agent)}/runtime`);
      }}
    />
  );
}
