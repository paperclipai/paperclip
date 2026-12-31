import type { Environment, InstanceSettings } from "@paperclipai/shared";
import type { environmentService } from "../environments.js";
import { isExecutionForcedToKubernetes } from "../execution-allowlist.js";

export async function resolveSshAuthenticationBeforeRouting(input: {
  agentDefaultEnvironmentId: string | null;
  lowTrustIssueEnvironmentId: string | null;
  environmentsSvc: Pick<ReturnType<typeof environmentService>, "getById">;
  instanceSettings: { get(): Promise<{
    defaultEnvironmentId: InstanceSettings["defaultEnvironmentId"];
    general: Pick<InstanceSettings["general"], "executionMode">;
  }> };
}): Promise<"host" | "managed" | null> {
  const settings = await input.instanceSettings.get();
  if (isExecutionForcedToKubernetes({ executionMode: settings.general.executionMode })) return null;
  const candidateIds = [
    input.lowTrustIssueEnvironmentId,
    input.agentDefaultEnvironmentId,
    settings.defaultEnvironmentId,
  ].filter((id): id is string => typeof id === "string" && id.length > 0);

  for (const id of candidateIds) {
    const environment = await input.environmentsSvc.getById(id);
    if (environment && environment.status === "active") {
      return environment.driver === "ssh"
        ? environment.config.useHostAuth === false
          ? "managed"
          : "host"
        : null;
    }
  }
  return null;
}
