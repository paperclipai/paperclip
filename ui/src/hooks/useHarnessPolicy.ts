import { useMemo } from "react";
import { createCloudHarnessPolicy } from "@/lib/cloud-harness-policy";
import { useDeploymentHealth } from "./useDeploymentHealth";

export function useHarnessPolicy() {
  const health = useDeploymentHealth();
  const availableHarnesses = health?.availableHarnesses ?? health?.cloud?.availableHarnesses;
  return useMemo(() => createCloudHarnessPolicy(availableHarnesses), [availableHarnesses]);
}
