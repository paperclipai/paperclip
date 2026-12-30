import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import type { KubeClients } from "../../src/kube-client.js";
import {
  clearSandboxExpiry,
  STOP_PROCESSES_SCRIPT,
  STOPPED_SANDBOX_RETENTION_MS,
  stopSandbox,
} from "../../src/lease-stop.js";

const NOW = Date.parse("2026-12-29T12:00:00.123Z");
const STOPPED = { exitCode: 0, stdout: "paperclip-sandbox-stopped\n", stderr: "" };

function notFound(): Error {
  return Object.assign(new Error("not found"), { code: 404 });
}

function clientsFor(cr: Record<string, unknown> | Error) {
  const get = cr instanceof Error ? vi.fn().mockRejectedValue(cr) : vi.fn().mockResolvedValue(cr);
  const patch = vi.fn().mockResolvedValue({});
  const remove = vi.fn();
  const clients = {
    custom: { getNamespacedCustomObject: get, patchNamespacedCustomObject: patch, deleteNamespacedCustomObject: remove },
    core: {
      readNamespacedPod: vi.fn().mockRejectedValue(notFound()),
      listNamespacedPod: vi.fn().mockResolvedValue({ items: [] }),
      deleteNamespacedPod: remove,
    },
  } as unknown as KubeClients;
  return { clients, patch, remove };
}

const input = (exec: ReturnType<typeof vi.fn>) => ({ namespace: "ns", name: "pc-abc", exec: exec as never, now: () => NOW });

const PID_NAMESPACE_COMMANDS = [
  ["unshare", "--user", "--map-root-user", "--pid", "--fork", "--kill-child", "--mount-proc"],
  ["sudo", "-n", "unshare", "--pid", "--fork", "--kill-child", "--mount-proc"],
];

function findPidNamespaceCommand(): string[] | undefined {
  if (process.platform !== "linux") return undefined;
  return PID_NAMESPACE_COMMANDS.find(([command, ...args]) => {
    const probe = spawnSync(command!, [...args, "sh", "-c", "echo $$"], { encoding: "utf8", timeout: 5_000 });
    return probe.status === 0 && probe.stdout.trim() === "1";
  });
}

const POD_SCENARIO = `
[ "$$" = 1 ] || exit 90
cd "$1" || exit 91
/bin/sh -c "sleep infinity" &
idle=$!
echo unsaved > result.txt
/bin/sh -c 'trap "" TERM; sleep 300 & echo $! > child.pid; while :; do sleep 1; done' &
command=$!
/bin/sh -c 'setsid sh -c "sleep 300; :" & echo $! > detached.pid'
until [ -s child.pid ] && [ -s detached.pid ]; do sleep 0.05; done
report() {
  for name in idle command child detached; do
    case "$name" in idle) pid=$idle ;; command) pid=$command ;; *) pid=$(cat "$name.pid") ;; esac
    state=$(sed -n 's/^State:[[:space:]]*\\([A-Z]\\).*/\\1/p' "/proc/$pid/status" 2>/dev/null)
    case "$state" in ""|Z|X) echo "$1 $name dead" ;; *) echo "$1 $name alive" ;; esac
  done
}
report before
/bin/sh -c "$2"
echo "exit $?"
report after
echo "file $(cat result.txt)"
`;

describe("stopSandbox", () => {
  it("sets the expiry before it kills the processes, and never deletes", async () => {
    const { clients, patch, remove } = clientsFor({ spec: {}, status: { podName: "pc-abc" } });
    const exec = vi.fn().mockResolvedValue(STOPPED);

    await expect(stopSandbox(clients, input(exec))).resolves.toBe("stopped");

    expect(patch).toHaveBeenCalledWith(expect.objectContaining({
      name: "pc-abc",
      body: [
        { op: "add", path: "/spec/shutdownPolicy", value: "Delete" },
        { op: "add", path: "/spec/shutdownTime", value: "2026-12-29T13:00:00Z" },
      ],
    }));
    expect(STOPPED_SANDBOX_RETENTION_MS).toBe(3_600_000);
    expect(patch.mock.invocationCallOrder[0]).toBeLessThan(exec.mock.invocationCallOrder[0]!);
    expect(exec).toHaveBeenCalledWith("pc-abc", ["/bin/sh", "-c", STOP_PROCESSES_SCRIPT]);
    expect(remove).not.toHaveBeenCalled();
  });

  it("does not extend the expiry on a retry", async () => {
    const { clients, patch } = clientsFor({ spec: { shutdownTime: "2026-12-29T12:30:00Z" }, status: { podName: "pc-abc" } });
    await stopSandbox(clients, input(vi.fn().mockResolvedValue(STOPPED)));
    expect(patch).not.toHaveBeenCalled();
  });

  it("reports a sandbox that no longer exists as destroyed", async () => {
    const exec = vi.fn();
    await expect(stopSandbox(clientsFor(notFound()).clients, input(exec))).resolves.toBe("destroyed");
    expect(exec).not.toHaveBeenCalled();
  });

  it.each([
    ["the command fails", { exitCode: 4, stdout: "", stderr: "1 processes still running" }],
    ["the confirmation is missing", { exitCode: 0, stdout: "", stderr: "" }],
  ])("throws and keeps the sandbox when %s", async (_name, result) => {
    const { clients, remove } = clientsFor({ spec: {}, status: { podName: "pc-abc" } });
    await expect(stopSandbox(clients, input(vi.fn().mockResolvedValue(result)))).rejects.toThrow(/did not confirm/);
    expect(remove).not.toHaveBeenCalled();
  });

  it("throws when the pod is missing, and when the cluster refuses access", async () => {
    await expect(stopSandbox(clientsFor({ spec: {}, status: {} }).clients, input(vi.fn()))).rejects.toThrow(/has no pod/);
    const denied = Object.assign(new Error("forbidden"), { code: 403 });
    await expect(stopSandbox(clientsFor(denied).clients, input(vi.fn()))).rejects.toThrow("forbidden");
  });

  it("uses a script that a POSIX shell accepts", () => {
    const result = spawnSync("sh", ["-n", "-c", STOP_PROCESSES_SCRIPT], { encoding: "utf8" });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  const pidNamespace = findPidNamespaceCommand();
  it.runIf(pidNamespace)("kills every process of the run, but keeps the idle workload and the files", { timeout: 30_000 }, () => {
    const workspace = mkdtempSync(join(tmpdir(), "paperclip-lease-stop-"));
    try {
      const [command, ...args] = pidNamespace!;
      const result = spawnSync(
        command!,
        [...args, "/bin/sh", "-c", POD_SCENARIO, "pod", workspace, STOP_PROCESSES_SCRIPT],
        { encoding: "utf8", timeout: 25_000 },
      );
      expect(result.stdout.trim().split("\n")).toEqual([
        "before idle alive",
        "before command alive",
        "before child alive",
        "before detached alive",
        "paperclip-sandbox-stopped",
        "exit 0",
        "after idle alive",
        "after command dead",
        "after child dead",
        "after detached dead",
        "file unsaved",
      ]);
      expect(result.status).toBe(0);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe("clearSandboxExpiry", () => {
  it("removes the expiry of a stopped sandbox", async () => {
    const { clients, patch } = clientsFor({ spec: { shutdownTime: "2026-12-29T13:00:00Z", shutdownPolicy: "Delete" } });
    await expect(clearSandboxExpiry(clients, "ns", "pc-abc")).resolves.toBe(true);
    expect(patch).toHaveBeenCalledWith(expect.objectContaining({
      body: [
        { op: "add", path: "/spec/shutdownPolicy", value: "Retain" },
        { op: "remove", path: "/spec/shutdownTime" },
      ],
    }));
  });

  it("changes nothing on a sandbox without expiry", async () => {
    const { clients, patch } = clientsFor({ spec: {} });
    await expect(clearSandboxExpiry(clients, "ns", "pc-abc")).resolves.toBe(true);
    expect(patch).not.toHaveBeenCalled();
  });

  it("reports a sandbox that is gone or being deleted", async () => {
    await expect(clearSandboxExpiry(clientsFor(notFound()).clients, "ns", "pc-abc")).resolves.toBe(false);
    const deleting = clientsFor({ metadata: { deletionTimestamp: "2026-12-29T13:00:00Z" }, spec: {} });
    await expect(clearSandboxExpiry(deleting.clients, "ns", "pc-abc")).resolves.toBe(false);
  });
});
