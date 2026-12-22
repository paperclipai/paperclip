import type { Environment } from "@paperclipai/shared";

export interface AzureFoundryTopologyInfo {
  mode: "computer" | "sandbox";
  modeLabel: string;
  isByoAks: boolean;
  badge: string;
  hostedAgentName: string;
}

export function describeAzureFoundryConfig(
  config: Record<string, unknown> | null | undefined,
): AzureFoundryTopologyInfo {
  const raw = config ?? {};
  const mode = raw.mode === "sandbox" ? "sandbox" : "computer";
  const aksResourceId =
    typeof raw.aksResourceId === "string" ? raw.aksResourceId.trim() : "";
  const isByoAks = aksResourceId.length > 0;
  const hostedAgentName =
    typeof raw.hostedAgentName === "string" && raw.hostedAgentName.trim().length > 0
      ? raw.hostedAgentName.trim()
      : "paperclip-foundry-runner";
  return {
    mode,
    modeLabel: mode === "sandbox" ? "Azure Foundry Sandbox" : "Azure Foundry Computer",
    isByoAks,
    badge: isByoAks
      ? "Running on your AKS cluster (KataVmIsolation)"
      : "Serverless Foundry Managed MicroVMs",
    hostedAgentName,
  };
}

export function environmentConnectionDetail(
  environment: Pick<Environment, "driver" | "config">,
): string | null {
  if (environment.driver === "ssh") {
    const host = typeof environment.config.host === "string" ? environment.config.host : "SSH host";
    const username = typeof environment.config.username === "string" ? environment.config.username : "user";
    return `${host} · ${username}`;
  }
  if (environment.driver === "sandbox" && environment.config.provider === "azure-foundry") {
    const info = describeAzureFoundryConfig(environment.config);
    return `${info.modeLabel} · ${info.hostedAgentName} · ${info.badge}`;
  }
  return null;
}
