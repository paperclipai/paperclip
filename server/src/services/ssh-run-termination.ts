import type { SshConnectionConfig } from "@paperclipai/adapter-utils/ssh";

type Run = { id: string; companyId: string; agentId: string; issueId: string | null; status: string };
type Lease = {
  companyId: string; heartbeatRunId: string | null; environmentId: string | null;
  issueId: string | null; provider: string | null; providerLeaseId: string | null;
  metadata: Record<string, unknown> | null;
};

/** Check the stored ownership and physical target before sending any signal. */
export function assertSshRunStopOwner(lease: Lease, run: Run | undefined, environment: { id: string }): asserts run is Run {
  if (!run || run.status !== "cancelled" || lease.provider !== "ssh" ||
      run.id !== lease.heartbeatRunId || run.companyId !== lease.companyId ||
      run.issueId !== lease.issueId ||
      lease.environmentId !== environment.id || lease.metadata?.agentId !== run.agentId) {
    throw new Error("SSH stop ownership mismatch");
  }
}

export function sshRunStopIdentity(lease: Lease, run: Run | undefined,
  environment: { id: string }, spec: SshConnectionConfig) {
  assertSshRunStopOwner(lease, run, environment);
  if (spec.host !== lease.metadata?.host || spec.port !== lease.metadata?.port ||
      spec.username !== lease.metadata?.username ||
      lease.providerLeaseId !== `ssh://${spec.username}@${spec.host}:${spec.port}${lease.metadata?.remoteCwd}`) {
    throw new Error("SSH stop target changed");
  }
  return { runId: run.id, companyId: run.companyId, agentId: run.agentId, username: spec.username };
}

export function verifySshRunStopProof(value: unknown, identity: ReturnType<typeof sshRunStopIdentity>) {
  const proof = value as Record<string, unknown> | null;
  if (!proof || proof.schema !== "paperclip.ssh-stop.v1" || proof.state !== "stopped" ||
      !Number.isInteger(proof.uid) || Number(proof.uid) < 0 ||
      !["subreaper", "account-quiescence"].includes(String(proof.method)) || !Array.isArray(proof.processes) ||
      proof.processes.some((entry: { pid?: unknown; startTicks?: unknown }) => !entry ||
        !Number.isInteger(entry.pid) || Number(entry.pid) <= 0 ||
        typeof entry.startTicks !== "string" || !/^\d+$/.test(entry.startTicks)) ||
      Object.entries(identity).some(([key, value]) => proof[key] !== value)) {
    throw new Error("SSH stop proof mismatch");
  }
  return { uid: Number(proof.uid), method: String(proof.method), processes: proof.processes };
}
