import type { KubeClients } from "./kube-client.js";
import { isKubeNotFoundError } from "./lease-lifecycle.js";
import { findPodForSandbox, getSandboxCr, patchSandboxCr } from "./sandbox-cr-orchestrator.js";

export const STOPPED_SANDBOX_RETENTION_MS = 60 * 60_000;

const STOPPED_MARKER = "paperclip-sandbox-stopped";

export const STOP_PROCESSES_SCRIPT = `
self=$$
ppid_of() {
  parent=; state=
  while read -r key value rest; do
    case "$key" in State:) state=$value ;; PPid:) parent=$value; return 0 ;; esac
  done 2>/dev/null < "/proc/$1/status"
  return 1
}
idle=
for dir in /proc/[0-9]*; do
  pid=\${dir#/proc/}
  ppid_of "$pid" || continue
  if [ "$parent" = 1 ] && { [ -z "$idle" ] || [ "$pid" -lt "$idle" ]; }; then idle=$pid; fi
done
[ -n "$idle" ] || { echo "idle workload not found" >&2; exit 3; }
pass=0
while [ "$pass" -lt 40 ]; do
  left=0
  for dir in /proc/[0-9]*; do
    pid=\${dir#/proc/}
    case "$pid" in 1|"$self"|"$idle") continue ;; esac
    ppid_of "$pid" || continue
    [ "$parent" = "$idle" ] && continue
    [ "$parent" = "$self" ] && continue
    case "$state" in Z|X) continue ;; esac
    left=$((left + 1))
    kill -9 "$pid" 2>/dev/null
  done
  [ "$left" = 0 ] && { echo ${STOPPED_MARKER}; exit 0; }
  pass=$((pass + 1))
  sleep 0.25
done
echo "$left processes still running" >&2
exit 4
`;

export interface StopSandboxInput {
  namespace: string;
  name: string;
  exec: (podName: string, command: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  now?: () => number;
}

export async function stopSandbox(
  clients: KubeClients,
  input: StopSandboxInput,
): Promise<"stopped" | "destroyed"> {
  const { namespace, name } = input;
  let podName: string | null;
  try {
    const cr = await getSandboxCr(clients, namespace, name);
    if (!sandboxExpiry(cr)) {
      const expiry = new Date((input.now?.() ?? Date.now()) + STOPPED_SANDBOX_RETENTION_MS);
      await patchSandboxCr(clients, namespace, name, [
        { op: "add", path: "/spec/shutdownPolicy", value: "Delete" },
        { op: "add", path: "/spec/shutdownTime", value: expiry.toISOString().replace(/\.\d+Z$/, "Z") },
      ]);
    }
    podName = await findPodForSandbox(clients, namespace, name);
  } catch (err) {
    if (isKubeNotFoundError(err)) return "destroyed";
    throw err;
  }
  if (!podName) {
    throw new Error(`Sandbox ${namespace}/${name} has no pod, so its stop cannot be confirmed yet.`);
  }

  const result = await input.exec(podName, ["/bin/sh", "-c", STOP_PROCESSES_SCRIPT]);
  if (result.exitCode !== 0 || result.stdout.trim() !== STOPPED_MARKER) {
    throw new Error(
      `Sandbox ${namespace}/${name} did not confirm that its processes stopped (exit ${result.exitCode}): ${result.stderr.trim().slice(0, 300)}`,
    );
  }
  return "stopped";
}

export async function clearSandboxExpiry(
  clients: KubeClients,
  namespace: string,
  name: string,
): Promise<boolean> {
  try {
    const cr = await getSandboxCr(clients, namespace, name);
    if ((cr.metadata as { deletionTimestamp?: unknown } | undefined)?.deletionTimestamp) return false;
    if (!sandboxExpiry(cr)) return true;
    await patchSandboxCr(clients, namespace, name, [
      { op: "add", path: "/spec/shutdownPolicy", value: "Retain" },
      { op: "remove", path: "/spec/shutdownTime" },
    ]);
    return true;
  } catch (err) {
    if (isKubeNotFoundError(err)) return false;
    throw err;
  }
}

function sandboxExpiry(cr: Record<string, unknown>): string | null {
  const value = (cr.spec as { shutdownTime?: unknown } | undefined)?.shutdownTime;
  return typeof value === "string" && value ? value : null;
}
