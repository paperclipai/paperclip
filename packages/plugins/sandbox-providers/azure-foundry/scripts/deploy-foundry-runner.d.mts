export interface DeployFoundryRunnerArgs {
  acr: string;
  projectEndpoint: string;
  agentName: string;
  imageTag: string;
  buildMode: string;
  cpu: string;
  memory: string;
  launcherSecret: string;
  trustFoundryHeaders: string | boolean;
  installAgentClis: string;
  dryRun: boolean;
}

export function parseDeployArgs(argv: string[]): DeployFoundryRunnerArgs;

export function assertNoReservedFoundryEnvPrefixes(envVars: Record<string, string>): void;

export function buildHostedAgentVersionPayload(opts: {
  acr: string;
  agentName: string;
  imageTag: string;
  cpu: string | number;
  memory: string;
  launcherSecret?: string;
  trustFoundryHeaders: string | boolean;
}): {
  imageRef: string;
  definition: {
    kind: "hosted";
    image: string;
    cpu: string;
    memory: string;
    container_protocol_versions: Array<{ protocol: string; version: string }>;
    environment_variables: Record<string, string>;
  };
};
