/**
 * SandboxOrchestrator implementation backed by the kubernetes-sigs/agent-sandbox
 * Sandbox CRD (agents.x-k8s.io), with the API version selected per lease.
 *
 * The Sandbox CR creates a long-lived pod that paperclip-server can exec into
 * for multi-command adapter-install workflows — the key architectural win over
 * the batch/v1 Job backend.
 *
 * Key semantic differences from jobOrchestrator:
 * - claim() creates a Sandbox CR via CustomObjectsApi instead of a batch Job
 * - getStatus() maps Sandbox phase (Pending|Ready|Terminating|Failed) to SandboxStatus
 * - findPod() reads status.podName from the Sandbox CR (falls back to label query)
 * - waitForCompletion() means "wait until pod is Ready to exec" NOT "wait until
 *   workload finishes". The Sandbox pod runs sleep infinity; execution completion
 *   is tracked by the individual execInPod() calls.
 * - release() deletes the Sandbox CR with Foreground propagation (controller
 *   tears down the underlying pod).
 *
 * NOTE: streamLogs() is provided for interface conformance but is limited —
 * the sleep-infinity pod has no meaningful stdout. Callers in execute mode
 * should use execInPod() and capture its stdout/stderr directly.
 */

import { kubernetesErrorStatus, type KubeClients } from "./kube-client.js";
import type { SandboxOrchestrator, SandboxStatus } from "./sandbox-orchestrator.js";

import { DEFAULT_SANDBOX_API_VERSION, SANDBOX_GROUP, SANDBOX_PLURAL, type SandboxApiVersion } from "./sandbox-cr-api.js";

export class SandboxCrTimeoutError extends Error {
  constructor(namespace: string, name: string, timeoutMs: number) {
    super(
      `Sandbox ${namespace}/${name} did not reach Ready phase within ${timeoutMs}ms`,
    );
    this.name = "SandboxCrTimeoutError";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type SandboxCondition = { type?: string; status?: string; reason?: string; message?: string };

function mapSandboxPhase(cr: Record<string, unknown>): SandboxStatus {
  const status = (cr.status as Record<string, unknown> | undefined) ?? {};
  const conditions = Array.isArray(status.conditions) ? status.conditions as SandboxCondition[] : [];
  const ready = conditions.find((condition) => condition?.type === "Ready");
  const finished = conditions.find((condition) => condition?.type === "Finished" && condition.status === "True");
  const failed = conditions.find((condition) => condition?.type === "Failed" && condition.status === "True");
  const metadata = cr.metadata as { deletionTimestamp?: unknown } | undefined;
  const terminating = Boolean(metadata?.deletionTimestamp)
    || status.phase === "Terminating"
    || ready?.reason === "PodTerminating";

  if (terminating) {
    return { phase: "Running", complete: false, active: 0, succeeded: 0, failed: 0, reason: "Terminating" };
  }

  const failure = failed
    ?? (finished?.reason === "PodFailed" ? finished : undefined)
    ?? (status.phase === "Failed" ? conditions.find((condition) => condition?.type === "Failed") : undefined)
    ?? (ready?.status === "False" && ready.reason === "PodFailed" ? ready : undefined);
  if (failure || status.phase === "Failed") {
    return {
      phase: "Failed", complete: false, active: 0, succeeded: 0, failed: 1,
      reason: failure?.reason ?? (typeof status.reason === "string" ? status.reason : undefined),
      message: failure?.message ?? (typeof status.message === "string" ? status.message : undefined),
    };
  }
  if (finished?.reason === "PodSucceeded" || status.phase === "Succeeded") {
    return {
      phase: "Succeeded", complete: true, active: 0, succeeded: 1, failed: 0,
      reason: finished?.reason ?? (typeof status.reason === "string" ? status.reason : undefined),
      message: finished?.message ?? (typeof status.message === "string" ? status.message : undefined),
    };
  }
  if (ready?.status === "True" || (!ready && status.phase === "Ready")) {
    return { phase: "Running", complete: false, active: 1, succeeded: 0, failed: 0 };
  }
  return {
    phase: "Pending", complete: false, active: 0, succeeded: 0, failed: 0,
    ...(ready?.reason ? { reason: ready.reason } : {}),
    ...(ready?.message ? { message: ready.message } : {}),
  };
}

export async function createSandboxCr(
  clients: KubeClients,
  namespace: string,
  manifest: Record<string, unknown>,
  version: SandboxApiVersion = DEFAULT_SANDBOX_API_VERSION,
): Promise<{ uid: string }> {
  const result = await clients.custom.createNamespacedCustomObject({
    group: SANDBOX_GROUP,
    version,
    namespace,
    plural: SANDBOX_PLURAL,
    body: manifest,
  });
  const uid = (result as { metadata?: { uid?: string } }).metadata?.uid;
  if (!uid) throw new Error("Sandbox CR created without a UID");
  return { uid };
}

export async function getSandboxCrStatus(
  clients: KubeClients,
  namespace: string,
  name: string,
  version: SandboxApiVersion = DEFAULT_SANDBOX_API_VERSION,
): Promise<SandboxStatus> {
  const result = await clients.custom.getNamespacedCustomObject({
    group: SANDBOX_GROUP,
    version,
    namespace,
    plural: SANDBOX_PLURAL,
    name,
  });
  return mapSandboxPhase(result as Record<string, unknown>);
}

/**
 * Returns the pod name backing a Sandbox CR.
 * Primary: read status.podName from the CR (set by the controller once ready).
 * Fallback: list pods in the namespace filtered by the paperclip.io/managed-by
 * label and the sandbox name label set on the pod template.
 */
export async function findPodForSandbox(
  clients: KubeClients,
  namespace: string,
  name: string,
  version: SandboxApiVersion = DEFAULT_SANDBOX_API_VERSION,
): Promise<string | null> {
  // Primary: read status.podName from the Sandbox CR
  const cr = await clients.custom.getNamespacedCustomObject({
    group: SANDBOX_GROUP,
    version,
    namespace,
    plural: SANDBOX_PLURAL,
    name,
  }) as Record<string, unknown>;

  const status = (cr.status as Record<string, unknown>) ?? {};
  const uid = (cr.metadata as { uid?: string } | undefined)?.uid;
  if (uid && typeof status.selector === "string" && status.selector) {
    const { items } = await clients.core.listNamespacedPod({ namespace, labelSelector: status.selector });
    const owned = items.filter((pod) => pod.metadata?.ownerReferences?.some(
      (owner) => owner.kind === "Sandbox" && owner.uid === uid,
    ));
    const pod = owned.find((item) => item.status?.phase === "Running") ?? owned[0];
    return pod?.metadata?.name ?? null;
  }
  const podName = status.podName as string | undefined;
  if (podName && podName.trim().length > 0) {
    return podName;
  }

  // Secondary: the agent-sandbox controller (v0.4.x) names the backing pod
  // EXACTLY after the Sandbox CR and labels it only with
  // agents.x-k8s.io/sandbox-name-hash (a hash, not the full name), so the
  // full-name label selector below matches nothing on that controller. An
  // exact-name GET is collision-free (unlike name-prefix matching, which
  // could hit a concurrent sandbox sharing a prefix) and resolves the pod on
  // every controller version that keeps pod name == sandbox name.
  try {
    const pod = (await clients.core.readNamespacedPod({ namespace, name })) as {
      metadata?: { name?: string };
    };
    if (pod?.metadata?.name) {
      return pod.metadata.name;
    }
  } catch (err) {
    const code =
      (err as { code?: number; statusCode?: number }).code ??
      (err as { code?: number; statusCode?: number }).statusCode;
    if (code !== 404) throw err;
  }

  // Fallback: list pods by a full-name sandbox label, for controller versions
  // that label pods with the sandbox name. A broader managed-by selector plus
  // name-prefix narrowing could match a concurrent sandbox whose generated
  // name shares a prefix, and exec would target the wrong lease's pod.
  const result = await clients.core.listNamespacedPod({
    namespace,
    labelSelector: `agents.x-k8s.io/sandbox-name=${name}`,
  });
  const items =
    (
      (
        result as {
          items?: {
            metadata?: { name?: string; labels?: Record<string, string> };
            status?: { phase?: string };
          }[];
        }
      ).items
    ) ?? [];

  // The label selector already scopes to exactly this sandbox's pod(s); keep a
  // defensive re-check on the label value only (no name-prefix matching).
  const matching = items.filter(
    (p) => (p.metadata?.labels ?? {})["agents.x-k8s.io/sandbox-name"] === name,
  );

  const running = matching.find((p) => p.status?.phase === "Running");
  return (running ?? matching[0])?.metadata?.name ?? null;
}

export async function streamSandboxLogs(
  clients: KubeClients,
  namespace: string,
  podName: string,
  onChunk: (stream: "stdout" | "stderr", text: string) => Promise<void>,
): Promise<void> {
  // V1 limitation: readNamespacedPodLog returns combined stdout. The
  // sleep-infinity pod will have minimal output; this is provided for interface
  // conformance. For actual command output, use execInPod() directly.
  const result = await clients.core.readNamespacedPodLog({
    namespace,
    name: podName,
  });
  const text = (result as string) ?? "";
  if (text.length > 0) await onChunk("stdout", text);
}

export async function deleteSandboxCr(
  clients: KubeClients,
  namespace: string,
  name: string,
  version: SandboxApiVersion = DEFAULT_SANDBOX_API_VERSION,
): Promise<void> {
  await clients.custom.deleteNamespacedCustomObject({
    group: SANDBOX_GROUP,
    version,
    namespace,
    plural: SANDBOX_PLURAL,
    name,
    propagationPolicy: "Foreground",
  });
}

/**
 * Wait until the Sandbox CR's pod reaches Ready phase (i.e., the pod is up and
 * exec-able). This is NOT waiting for a workload to finish — the Sandbox pod
 * runs sleep infinity indefinitely. Execution completion is tracked by the
 * individual execInPod() calls.
 *
 * Throws SandboxCrTimeoutError if Ready is not reached within timeoutMs.
 * Throws if the Sandbox transitions to Failed.
 */
export async function waitForSandboxReady(
  clients: KubeClients,
  namespace: string,
  name: string,
  opts: { timeoutMs: number; pollMs?: number } = {
    timeoutMs: 120_000,
    pollMs: 2000,
  },
  version: SandboxApiVersion = DEFAULT_SANDBOX_API_VERSION,
): Promise<SandboxStatus> {
  const deadline = Date.now() + opts.timeoutMs;
  const pollMs = opts.pollMs ?? 2000;

  while (Date.now() < deadline) {
    const cr = await clients.custom.getNamespacedCustomObject({
      group: SANDBOX_GROUP,
      version,
      namespace,
      plural: SANDBOX_PLURAL,
      name,
    }) as Record<string, unknown>;

    const status = mapSandboxPhase(cr);
    if (status.active > 0) return status;
    if (status.phase === "Failed") {
      throw new Error(
        `Sandbox ${namespace}/${name} failed: ${status.reason ?? "unknown reason"} — ${status.message ?? ""}`,
      );
    }
    if (status.phase === "Succeeded") {
      throw new Error(
        `Sandbox ${namespace}/${name} completed successfully before becoming Ready`,
      );
    }
    if (status.reason === "Terminating") {
      // A Sandbox being torn down will never transition to Ready. Polling
      // until the deadline would burn the full timeoutMs (potentially
      // 30+ minutes) before throwing a generic timeout. Fail fast instead
      // so the caller can surface a clear "the lease is being released"
      // error and decide whether to retry against a fresh Sandbox.
      throw new Error(
        `Sandbox ${namespace}/${name} is Terminating — cannot wait for Ready`,
      );
    }
    // Pending — keep polling
    await sleep(pollMs);
  }

  throw new SandboxCrTimeoutError(namespace, name, opts.timeoutMs);
}

/**
 * Sandbox CR-backed conformance to SandboxOrchestrator.
 *
 * waitForCompletion semantics change: for this backend, "completion" means
 * "pod is up and Ready to exec into" — NOT "workload finished". The actual
 * command execution and its completion is handled by execInPod().
 */
export function createSandboxCrOrchestrator(version: SandboxApiVersion): SandboxOrchestrator {
  return {
    claim: (clients, namespace, manifest) => createSandboxCr(clients, namespace, manifest, version),
    getStatus: (clients, namespace, name) => getSandboxCrStatus(clients, namespace, name, version),
    findPod: (clients, namespace, name) => findPodForSandbox(clients, namespace, name, version),
    streamLogs: streamSandboxLogs,
    release: (clients, namespace, name) => deleteSandboxCr(clients, namespace, name, version),
    waitForCompletion: (clients, namespace, name, opts) => waitForSandboxReady(clients, namespace, name, opts, version),
  };
}
