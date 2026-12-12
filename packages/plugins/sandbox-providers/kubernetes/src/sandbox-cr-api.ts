export const SANDBOX_GROUP = "agents.x-k8s.io";
export const SANDBOX_API_VERSIONS = ["v1alpha1", "v1beta1"] as const;
export type SandboxApiVersion = (typeof SANDBOX_API_VERSIONS)[number];
export const DEFAULT_SANDBOX_API_VERSION: SandboxApiVersion = "v1alpha1";

export function sandboxApiVersionOf(value: unknown): SandboxApiVersion | undefined {
  return SANDBOX_API_VERSIONS.find((version) => version === value);
}

export function sandboxApiGroupVersion(version: SandboxApiVersion): string {
  return `${SANDBOX_GROUP}/${version}`;
}
export const SANDBOX_PLURAL = "sandboxes";
