/**
 * Resume + destroy lifecycle helpers for Kubernetes sandbox leases.
 *
 * Resume semantics: a lease is resumable only while its workload resource
 * (Sandbox CR or Job) still exists and its pod is Running/Ready (or becomes
 * Ready within a short bounded wait). Unlike Daytona — where a stopped sandbox
 * can be started again by ID — Kubernetes pods are NOT restartable: once the
 * pod backing a lease is gone or terminally failed, the lease can never be
 * revived in place. That asymmetry is intentional; the plugin reports the
 * lease as expired and the server falls back to a fresh acquireLease, which
 * provisions a new pod.
 *
 * Destroy semantics: the forced cleanup path. Deletes every resource
 * acquireLease created (Sandbox CR / Job, its pod, the per-run Secret),
 * treating 404s as success so it is idempotent and safe to call against
 * half-deleted leases.
 */

import type { KubeClients } from "./kube-client.js";
import { deleteJob, findPodForJob, getJobStatus } from "./job-orchestrator.js";
import {
  deleteSandboxCr,
  findPodForSandbox,
  waitForSandboxReady,
} from "./sandbox-cr-orchestrator.js";

/** True when a Kubernetes API error means "resource not found" (HTTP 404). */
export function isKubeNotFoundError(err: unknown): boolean {
  const code = (err as { code?: number; statusCode?: number }).code
    ?? (err as { code?: number; statusCode?: number }).statusCode;
  return code === 404;
}

async function ignoreNotFound(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch (err) {
    if (!isKubeNotFoundError(err)) throw err;
  }
}

export type ResumeCheckResult =
  | { resumable: true; podName: string | null; phase: "Pending" | "Running" }
  | { resumable: false; reason: string };

export interface ResumeCheckInput {
  namespace: string;
  /** Workload resource name (Sandbox CR name or Job name) == providerLeaseId. */
  name: string;
  backend: "sandbox-cr" | "job";
  /** Bounded wait for an existing Sandbox pod to report Ready. */
  readyTimeoutMs?: number;
  pollMs?: number;
}

/**
 * Check whether the workload behind a lease is still alive and exec-able.
 * Returns `resumable: false` (never throws "expected" states) when the
 * resource is gone (404), terminally failed, terminating, or doesn't become
 * Ready within the bounded wait — all of which mean the caller should fall
 * back to a fresh acquireLease.
 */
export async function checkLeaseResumable(
  clients: KubeClients,
  input: ResumeCheckInput,
): Promise<ResumeCheckResult> {
  if (input.backend === "sandbox-cr") {
    // Bounded wait for the Sandbox to report Ready. waitForSandboxReady fails
    // fast on Failed/Terminating; a timeout means the pod never came up. None
    // of those states are resumable — k8s pods cannot be restarted in place.
    try {
      await waitForSandboxReady(clients, input.namespace, input.name, {
        timeoutMs: input.readyTimeoutMs ?? 30_000,
        pollMs: input.pollMs ?? 1_000,
      });
    } catch (err) {
      if (isKubeNotFoundError(err)) {
        return { resumable: false, reason: "Sandbox CR no longer exists" };
      }
      return {
        resumable: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    let podName: string | null;
    try {
      podName = await findPodForSandbox(clients, input.namespace, input.name);
    } catch (err) {
      // CR deleted between the readiness check and the pod lookup.
      if (isKubeNotFoundError(err)) {
        return { resumable: false, reason: "Sandbox CR no longer exists" };
      }
      throw err;
    }
    if (!podName) {
      return {
        resumable: false,
        reason: "Sandbox is Ready but no backing pod was found",
      };
    }

    // Confirm the pod itself is Running and not being torn down — the CR
    // status can lag pod deletion.
    let pod: { metadata?: { deletionTimestamp?: unknown }; status?: { phase?: string } };
    try {
      pod = await clients.core.readNamespacedPod({
        namespace: input.namespace,
        name: podName,
      }) as typeof pod;
    } catch (err) {
      if (isKubeNotFoundError(err)) {
        return { resumable: false, reason: `Pod ${podName} no longer exists` };
      }
      throw err;
    }
    const podPhase = pod.status?.phase;
    const terminating = Boolean(pod.metadata?.deletionTimestamp);
    if (podPhase !== "Running" || terminating) {
      return {
        resumable: false,
        reason: `Pod ${podName} is ${terminating ? "terminating" : podPhase ?? "in an unknown phase"}`,
      };
    }
    return { resumable: true, podName, phase: "Running" };
  }

  // ── Job backend ───────────────────────────────────────────────────────────
  let status;
  try {
    status = await getJobStatus(clients, input.namespace, input.name);
  } catch (err) {
    if (isKubeNotFoundError(err)) {
      return { resumable: false, reason: "Job no longer exists" };
    }
    throw err;
  }
  if (status.phase === "Succeeded" || status.phase === "Failed") {
    // Terminal Jobs cannot be re-run in place.
    return { resumable: false, reason: `Job is ${status.phase}` };
  }
  // Pending/Running Jobs are resumable: execute() waits for completion
  // itself, so a not-yet-scheduled pod (podName null) is fine here.
  const podName = await findPodForJob(clients, input.namespace, input.name);
  return {
    resumable: true,
    podName,
    phase: status.phase === "Running" ? "Running" : "Pending",
  };
}

export interface DestroyLeaseInput {
  namespace: string;
  /** Workload resource name (Sandbox CR name or Job name) == providerLeaseId. */
  name: string;
  backend: "sandbox-cr" | "job";
  podName: string | null;
  secretName: string | null;
}

export interface DestroyLeaseOptions {
  timeoutMs?: number;
  pollMs?: number;
}

export class LeaseTerminationTimeoutError extends Error {
  constructor(namespace: string, name: string, timeoutMs: number, remaining: string[]) {
    super(
      `Kubernetes lease ${namespace}/${name} was not fully deleted within ${timeoutMs}ms; remaining: ${remaining.join(", ")}`,
    );
    this.name = "LeaseTerminationTimeoutError";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function resourceExists(read: () => Promise<unknown>): Promise<boolean> {
  try {
    await read();
    return true;
  } catch (err) {
    if (isKubeNotFoundError(err)) return false;
    throw err;
  }
}

async function findRemainingLeaseResources(
  clients: KubeClients,
  input: DestroyLeaseInput,
): Promise<string[]> {
  const checks: Promise<string | null>[] = [
    (input.backend === "sandbox-cr"
      ? resourceExists(() =>
          clients.custom.getNamespacedCustomObject({
            group: "agents.x-k8s.io",
            version: "v1alpha1",
            namespace: input.namespace,
            plural: "sandboxes",
            name: input.name,
          }),
        )
      : resourceExists(() =>
          clients.batch.readNamespacedJobStatus({
            namespace: input.namespace,
            name: input.name,
          }),
        )
    ).then((exists) => (exists ? `${input.backend}/${input.name}` : null)),
  ];

  if (input.podName) {
    checks.push(
      resourceExists(() =>
        clients.core.readNamespacedPod({
          namespace: input.namespace,
          name: input.podName!,
        }),
      ).then((exists) => (exists ? `pod/${input.podName}` : null)),
    );
  } else {
    if (input.backend === "sandbox-cr") {
      // agent-sandbox v0.4.x names the pod exactly after the Sandbox CR and
      // labels it only with a hash, so the full-name selector below cannot
      // find that controller version. Check the collision-free exact name too.
      checks.push(
        resourceExists(() =>
          clients.core.readNamespacedPod({
            namespace: input.namespace,
            name: input.name,
          }),
        ).then((exists) => (exists ? `pod/${input.name}` : null)),
      );
    }
    const labelSelector =
      input.backend === "sandbox-cr"
        ? `agents.x-k8s.io/sandbox-name=${input.name}`
        : `job-name=${input.name}`;
    checks.push(
      clients.core
        .listNamespacedPod({ namespace: input.namespace, labelSelector })
        .then((result) => {
          const items = (result as { items?: unknown[] }).items ?? [];
          return items.length > 0 ? `pods/${input.name}` : null;
        }),
    );
  }

  if (input.secretName) {
    checks.push(
      resourceExists(() =>
        clients.core.readNamespacedSecret({
          namespace: input.namespace,
          name: input.secretName!,
        }),
      ).then((exists) => (exists ? `secret/${input.secretName}` : null)),
    );
  }

  return (await Promise.all(checks)).filter((resource): resource is string => resource !== null);
}

export async function waitForLeaseResourcesDeleted(
  clients: KubeClients,
  input: DestroyLeaseInput,
  options: DestroyLeaseOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const pollMs = options.pollMs ?? 250;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const remaining = await findRemainingLeaseResources(clients, input);
    if (remaining.length === 0) return;
    if (Date.now() >= deadline) {
      throw new LeaseTerminationTimeoutError(
        input.namespace,
        input.name,
        timeoutMs,
        remaining,
      );
    }
    await sleep(pollMs);
  }
}

/**
 * Forcibly delete every resource acquireLease created for this lease.
 * Workload first (its deletion cascades to the pod and, via ownerReferences,
 * the per-run Secret in the normal case); then the pod and Secret explicitly
 * so a wedged controller or broken ownerRef cannot strand them. Every delete
 * treats 404 as success — destroy is idempotent.
 */
export async function destroyLeaseResources(
  clients: KubeClients,
  input: DestroyLeaseInput,
  options: DestroyLeaseOptions = {},
): Promise<void> {
  if (input.backend === "sandbox-cr") {
    await ignoreNotFound(deleteSandboxCr(clients, input.namespace, input.name));
  } else {
    await ignoreNotFound(deleteJob(clients, input.namespace, input.name));
  }
  if (input.podName) {
    await ignoreNotFound(
      clients.core.deleteNamespacedPod({
        namespace: input.namespace,
        name: input.podName,
      }),
    );
  }
  if (input.secretName) {
    await ignoreNotFound(
      clients.core.deleteNamespacedSecret({
        namespace: input.namespace,
        name: input.secretName,
      }),
    );
  }
  await waitForLeaseResourcesDeleted(clients, input, options);
}
