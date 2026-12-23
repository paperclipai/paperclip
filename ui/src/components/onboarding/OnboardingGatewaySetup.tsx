import { useState } from "react";
import type { AiConnectionBinding } from "@paperclipai/shared";
import { useAzureFoundryEnabled } from "@/hooks/useAzureFoundryEnabled";
import { AiProviderSetup } from "../ai-connections/AiProviderSetup";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";

export function OnboardingGatewaySetup({
  companyId,
  agentId,
  environmentId,
  adapterType,
  disabled,
  className,
  onComplete,
}: {
  companyId: string;
  agentId?: string;
  environmentId?: string;
  adapterType: "codex_local" | "claude_local";
  disabled?: boolean;
  className?: string;
  onComplete: (binding: Exclude<AiConnectionBinding, { mode: "responsible_user" }>) => void;
}) {
  const [openMode, setOpenMode] = useState<"gateway" | "microsoft-foundry" | null>(null);
  const { enabled: azureFoundryEnabled } = useAzureFoundryEnabled();
  return <>
    <div className="flex flex-wrap items-center gap-1">
      {adapterType === "codex_local" && azureFoundryEnabled && (
        <Button
          type="button"
          variant="ghost"
          className={className}
          disabled={disabled}
          onClick={() => setOpenMode("microsoft-foundry")}
        >
          Use Microsoft Foundry
        </Button>
      )}
      <Button type="button" variant="ghost" className={className} disabled={disabled} onClick={() => setOpenMode("gateway")}>
        Use a custom gateway
      </Button>
    </div>
    <Dialog open={openMode !== null} onOpenChange={(nextOpen) => { if (!nextOpen) setOpenMode(null); }}>
      <DialogContent className="max-h-(--sz-85vh) overflow-y-auto sm:max-w-2xl" onKeyDown={event => event.stopPropagation()}>
        <DialogHeader>
          <DialogTitle>
            {openMode === "microsoft-foundry" ? "Microsoft Foundry connection" : "Custom gateway connection"}
          </DialogTitle>
          <DialogDescription>
            {openMode === "microsoft-foundry"
              ? "Connect your Azure Microsoft Foundry project, then choose a model deployment and test it with your agent."
              : "Save the connection, then choose a model and test it with your agent."}
          </DialogDescription>
        </DialogHeader>
        {openMode && (
          <AiProviderSetup
            companyId={companyId}
            agentId={agentId}
            environmentId={environmentId}
            initialProvider={openMode === "microsoft-foundry" ? "microsoft-foundry" : "gateway"}
            initialProtocol={adapterType === "codex_local" ? "responses" : "messages"}
            submitLabel="Save connection"
            onCancel={() => setOpenMode(null)}
            onComplete={binding => { setOpenMode(null); onComplete(binding); }}
          />
        )}
      </DialogContent>
    </Dialog>
  </>;
}

export function OnboardingCloudProviderSetup({
  companyId,
  agentId,
  environmentId,
  disabled,
  onComplete,
}: {
  companyId: string;
  agentId?: string;
  environmentId?: string;
  disabled?: boolean;
  onComplete: (binding: Exclude<AiConnectionBinding, { mode: "responsible_user" }>) => void;
}) {
  const [open, setOpen] = useState(false);
  const { enabled: azureFoundryEnabled } = useAzureFoundryEnabled();
  return <>
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="-ml-2 mt-2 text-xs text-muted-foreground hover:text-foreground"
      disabled={disabled}
      onClick={() => setOpen(true)}
    >
      {azureFoundryEnabled
        ? "Use Microsoft Foundry, Bedrock, or another model gateway"
        : "Use Bedrock or another model gateway"}
    </Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-(--sz-85vh) overflow-y-auto sm:max-w-2xl" onKeyDown={event => event.stopPropagation()}>
        <DialogHeader>
          <DialogTitle>Connect a cloud or gateway model provider</DialogTitle>
          <DialogDescription>
            {azureFoundryEnabled
              ? "Connect Microsoft Foundry, Amazon Bedrock, OpenRouter, or a custom OpenAI/Anthropic gateway for your agent."
              : "Connect Amazon Bedrock, OpenRouter, or a custom OpenAI/Anthropic gateway for your agent."}
          </DialogDescription>
        </DialogHeader>
        <AiProviderSetup
          companyId={companyId}
          agentId={agentId}
          environmentId={environmentId}
          advancedOnly
          submitLabel="Save connection"
          onCancel={() => setOpen(false)}
          onComplete={binding => { setOpen(false); onComplete(binding); }}
        />
      </DialogContent>
    </Dialog>
  </>;
}
