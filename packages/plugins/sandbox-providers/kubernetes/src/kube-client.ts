import {
  KubeConfig,
  CoreV1Api,
  BatchV1Api,
  CustomObjectsApi,
  NetworkingV1Api,
  RbacAuthorizationV1Api,
} from "@kubernetes/client-node";

export interface CreateKubeConfigInput {
  inCluster?: boolean;
  kubeconfig?: string;
}

export function createKubeConfig(input: CreateKubeConfigInput): KubeConfig {
  const kc = new KubeConfig();
  if (input.inCluster) {
    kc.loadFromCluster();
    return kc;
  }
  if (input.kubeconfig && input.kubeconfig.trim().length > 0) {
    kc.loadFromString(input.kubeconfig);
    return kc;
  }
  throw new Error("createKubeConfig requires either inCluster=true or a kubeconfig string");
}

export interface KubeClients {
  core: CoreV1Api;
  batch: BatchV1Api;
  custom: CustomObjectsApi;
  networking: NetworkingV1Api;
  rbac: RbacAuthorizationV1Api;
}

export function makeKubeClients(kc: KubeConfig): KubeClients {
  return {
    core: kc.makeApiClient(CoreV1Api),
    batch: kc.makeApiClient(BatchV1Api),
    custom: kc.makeApiClient(CustomObjectsApi),
    networking: kc.makeApiClient(NetworkingV1Api),
    rbac: kc.makeApiClient(RbacAuthorizationV1Api),
  };
}

function readStatusBody(error: unknown): { code?: number; message?: string } | undefined {
  if (!error || typeof error !== "object") return undefined;
  const response = error as { body?: unknown; response?: { body?: unknown } };
  let body = response.body ?? response.response?.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      return undefined;
    }
  }
  return body && typeof body === "object" ? body as { code?: number; message?: string } : undefined;
}

export function kubernetesErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const response = error as { code?: unknown; statusCode?: number; response?: { statusCode?: number } };
  return (typeof response.code === "number" ? response.code : undefined)
    ?? response.statusCode ?? response.response?.statusCode ?? readStatusBody(error)?.code;
}

export function kubernetesErrorMessage(error: unknown): string {
  const message = readStatusBody(error)?.message;
  return typeof message === "string" && message
    ? message
    : error instanceof Error ? error.message : String(error);
}
