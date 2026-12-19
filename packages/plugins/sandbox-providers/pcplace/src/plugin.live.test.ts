import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import plugin from "./plugin.js";

// Live: against api.pc.place with an existing PC (PCPLACE_LIVE_PC) and its key (PCPLACE_LIVE_KEY).
const pcName = process.env.PCPLACE_LIVE_PC ?? "";
const config = {
  apiKey: process.env.PCPLACE_API_TOKEN,
  sshIdentityFile: process.env.PCPLACE_LIVE_KEY,
  reuseLease: true,
};

describe.skipIf(!pcName)("PC Place live", () => {
  it("resume, setup, execute, pause, resume again", async () => {
    const d = plugin.definition;
    const t0 = Date.now();
    const lease = await d.onEnvironmentResumeLease!({ driverKey: "pcplace", providerLeaseId: pcName, config } as never);
    expect(lease.providerLeaseId).toBe(pcName);
    console.log("resumed in", Date.now() - t0, "ms", JSON.stringify(lease.metadata));
    const setup = await d.onEnvironmentExecute!({ driverKey: "pcplace", config, lease, command: "bash",
      args: ["-lc", (await import("./plugin.js")).DEFAULT_SETUP_SCRIPT + " && node -v"], timeoutMs: 300000 } as never);
    console.log("setup:", setup.exitCode, setup.stdout.trim(), setup.stderr.trim().slice(-300));
    expect(setup.exitCode).toBe(0);
    const run = await d.onEnvironmentExecute!({ driverKey: "pcplace", config, lease, command: "sh",
      args: ["-c", "echo cwd=$(pwd); node -v; claude --version; echo FOO=$FOO; cat"], env: { FOO: "it's a b" }, stdin: "from stdin\n" } as never);
    console.log("run:", run.exitCode, JSON.stringify(run.stdout));
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("FOO=it's a b");
    expect(run.stdout).toContain("from stdin");
    const t1 = Date.now();
    const receipt = await d.onEnvironmentReleaseLease!({ driverKey: "pcplace", providerLeaseId: pcName, config } as never);
    expect(receipt).toEqual({ providerLeaseId: pcName, state: "stopped" });
    expect(await d.onEnvironmentInspectLease!({ driverKey: "pcplace", providerLeaseId: pcName, config } as never)).toEqual({
      providerLeaseId: pcName,
      state: "stopped",
    });
    console.log("paused in", Date.now() - t1, "ms");
    const t2 = Date.now();
    const again = await d.onEnvironmentResumeLease!({ driverKey: "pcplace", providerLeaseId: pcName,
      leaseMetadata: lease.metadata, config } as never);
    console.log("resumed again in", Date.now() - t2, "ms");
    const up = await d.onEnvironmentExecute!({ driverKey: "pcplace", config, lease: again, command: "sh", args: ["-c", "uptime -p; node -v"] } as never);
    console.log("after resume:", JSON.stringify(up.stdout));
    expect(up.exitCode).toBe(0);
  }, 600000);
});

describe.skipIf(!process.env.PCPLACE_LIVE_CREATE)("PC Place live create", () => {
  it("acquire a new PC, execute, destroy", async () => {
    const d = plugin.definition;
    const cfg = { apiKey: process.env.PCPLACE_API_TOKEN, sshIdentityFile: process.env.PCPLACE_LIVE_KEY, size: "2gb", namePrefix: "paperclip-test" };
    const t0 = Date.now();
    const lease = await d.onEnvironmentAcquireLease!({ driverKey: "pcplace", config: cfg } as never);
    console.log("acquired", lease.providerLeaseId, "in", Date.now() - t0, "ms");
    try {
      const run = await d.onEnvironmentExecute!({ driverKey: "pcplace", config: cfg, lease, command: "sh",
        args: ["-c", "pwd; node -v; claude --version; nproc; free -m | head -2"] } as never);
      console.log("run:", run.exitCode, JSON.stringify(run.stdout));
      expect(run.exitCode).toBe(0);
      // Commands run in a systemd scope (inLeaseScope): systemd-run must pass "$VAR" and "${VAR}" through untouched,
      // in the script, in arguments and in environment values, so the command's own shell expands them.
      const dollars = await d.onEnvironmentExecute!({ driverKey: "pcplace", config: cfg, lease, command: "sh",
        args: ["-c", 'echo "FOO=$FOO"; echo "BRACED=${FOO}"; echo "ARG=$1"; echo "VAL=$BAR"', "sh", "$HOME ${PATH} $$"],
        env: { FOO: "it's a b", BAR: "cost $5 ${USER}" } } as never);
      console.log("dollars:", dollars.exitCode, JSON.stringify(dollars.stdout));
      expect(dollars.exitCode).toBe(0);
      expect(dollars.stdout).toBe("FOO=it's a b\nBRACED=it's a b\nARG=$HOME ${PATH} $$\nVAL=cost $5 ${USER}\n");
    } finally {
      const t1 = Date.now();
      await d.onEnvironmentDestroyLease!({ driverKey: "pcplace", providerLeaseId: lease.providerLeaseId, config: cfg } as never);
      console.log("destroyed in", Date.now() - t1, "ms");
    }
  }, 900000);
});

// Live: a cancelled run must not leave any of its processes to carry on after the PC resumes (PC Place keeps a
// paused PC's memory). One command double-forks a daemon and returns; another ignores SIGTERM and starts a process
// in a new session and one under sudo.
describe.skipIf(!process.env.PCPLACE_LIVE_CANCEL)("PC Place live cancel", () => {
  it("stop with cancelActiveWork stops every process the command started, then pauses", async () => {
    const d = plugin.definition;
    const cfg = { apiKey: process.env.PCPLACE_API_TOKEN, sshIdentityFile: process.env.PCPLACE_LIVE_KEY, size: "2gb", namePrefix: "paperclip-cancel", reuseLease: true };
    const lease = await d.onEnvironmentAcquireLease!({ driverKey: "pcplace", config: cfg } as never);
    const name = lease.providerLeaseId as string;
    try {
      const script = [
        "trap '' TERM",
        "rm -f /tmp/cancel-marker",
        "(trap '' TERM; while :; do date +%s >> /tmp/cancel-marker; sleep 1; done) &",
        "setsid sh -c 'trap \"\" TERM; while :; do sleep 1; done' &",
        "sudo -n sh -c 'trap \"\" TERM; while :; do sleep 1; done' &",
        "wait",
      ].join("\n");
      // A daemon: double-forked into its own session, ignoring SIGTERM. Its command has returned (and its
      // timeout wrapper exited) before the cancel, so only the lease's cgroup still knows about it.
      const daemon = "(setsid sh -c 'trap \"\" TERM; while :; do date +%s >> /tmp/daemon-marker; sleep 1; done' " +
        "</dev/null >/dev/null 2>&1 &); exit 0";
      const started = await d.onEnvironmentExecute!({ driverKey: "pcplace", config: cfg, lease, command: "sh", args: ["-c", daemon], timeoutMs: 60000 } as never);
      expect(started.exitCode).toBe(0);
      const running = d.onEnvironmentExecute!({ driverKey: "pcplace", config: cfg, lease, command: "sh", args: ["-c", script], timeoutMs: 600000 } as never);
      await new Promise((resolve) => setTimeout(resolve, 5000));
      const t0 = Date.now();
      const receipt = await d.onEnvironmentStopLease!({ driverKey: "pcplace", providerLeaseId: name, cancelActiveWork: true, config: cfg } as never);
      console.log("cancelled and paused in", Date.now() - t0, "ms");
      expect(receipt).toEqual({ providerLeaseId: name, state: "stopped" });
      const ended = await running;
      console.log("the cancelled command returned", ended.exitCode, ended.signal);
      const again = await d.onEnvironmentResumeLease!({ driverKey: "pcplace", providerLeaseId: name, leaseMetadata: lease.metadata, config: cfg } as never);
      const look = "a=$(cat /tmp/cancel-marker /tmp/daemon-marker | wc -l); sleep 3; b=$(cat /tmp/cancel-marker /tmp/daemon-marker | wc -l); echo grew=$((b-a)); " +
        "pgrep -c -f '^(sudo -n )?sh -c trap' || true";
      const after = await d.onEnvironmentExecute!({ driverKey: "pcplace", config: cfg, lease: again, command: "sh", args: ["-c", look] } as never);
      console.log("after resume:", JSON.stringify(after.stdout));
      expect(after.stdout).toContain("grew=0");
      expect(after.stdout.trim().split("\n").at(-1)).toBe("0");
    } finally {
      await d.onEnvironmentDestroyLease!({ driverKey: "pcplace", providerLeaseId: name, config: cfg } as never);
      console.log("destroyed", name);
    }
  }, 900000);
});

// Live: a command that prints far more than the cap is stopped, its output truncated to the cap, and nothing of it
// keeps running on the PC; timeoutMs 0 still runs under a deadline.
describe.skipIf(!process.env.PCPLACE_LIVE_OUTPUT)("PC Place live output cap", () => {
  it("caps a 200 MB stdout, stops the command, and keeps a deadline for timeoutMs 0", async () => {
    const d = plugin.definition;
    const cap = 1024 * 1024;
    const cfg = { apiKey: process.env.PCPLACE_API_TOKEN, sshIdentityFile: process.env.PCPLACE_LIVE_KEY, size: "2gb",
      namePrefix: "paperclip-output", maxOutputBytes: cap };
    const lease = await d.onEnvironmentAcquireLease!({ driverKey: "pcplace", config: cfg } as never);
    try {
      const rss0 = process.memoryUsage().rss;
      const t0 = Date.now();
      const big = await d.onEnvironmentExecute!({ driverKey: "pcplace", config: cfg, lease, command: "sh",
        args: ["-c", "yes | head -c 200M"], timeoutMs: 0 } as never);
      console.log("big:", Date.now() - t0, "ms", big.exitCode, big.signal, big.stdout.length, JSON.stringify(big.stderr.slice(-200)),
        JSON.stringify(big.metadata), "rss grew MB", Math.round((process.memoryUsage().rss - rss0) / 1e6));
      expect(big.exitCode).toBeNull();
      expect(big.timedOut).toBe(false);
      expect(Buffer.byteLength(big.stdout)).toBe(cap);
      expect(big.stdout.startsWith("y\ny\n")).toBe(true);
      expect(big.stderr).toContain(`stdout exceeded the ${cap}-byte cap`);
      expect(big.metadata).toMatchObject({ outputTruncated: true, outputLimitExceeded: "stdout", maxOutputBytes: cap });
      const bigErr = await d.onEnvironmentExecute!({ driverKey: "pcplace", config: cfg, lease, command: "sh",
        args: ["-c", "yes 1>&2"], timeoutMs: 60000 } as never);
      expect(bigErr.metadata).toMatchObject({ outputTruncated: true, outputLimitExceeded: "stderr" });
      // A command that ignores SIGPIPE and goes on after its output is cut off is stopped on the PC too.
      const t1 = Date.now();
      const stubborn = await d.onEnvironmentExecute!({ driverKey: "pcplace", config: cfg, lease, command: "sh",
        args: ["-c", "trap '' PIPE; rm -f /tmp/after; yes | head -c 50M; sleep 8; touch /tmp/after"], timeoutMs: 120000 } as never);
      console.log("stubborn:", Date.now() - t1, "ms", JSON.stringify(stubborn.metadata));
      expect(stubborn.metadata).toMatchObject({ outputTruncated: true, outputLimitExceeded: "stdout" });
      const rightAfter = await d.onEnvironmentExecute!({ driverKey: "pcplace", config: cfg, lease, command: "sh",
        args: ["-c", "pgrep -c -x sleep || true; systemctl --user list-units --no-legend 'paperclip-cmd-*' | grep -v \"$(cat /proc/self/cgroup | sed 's#.*/##')\" | wc -l"] } as never);
      console.log("right after the capped return (sleeps, other paperclip-cmd scopes):", JSON.stringify(rightAfter.stdout));
      expect(rightAfter.stdout.trim().split("\n")).toEqual(["0", "0"]);
      await new Promise((resolve) => setTimeout(resolve, 10000));
      const after = await d.onEnvironmentExecute!({ driverKey: "pcplace", config: cfg, lease, command: "sh",
        args: ["-c", "test -e /tmp/after && echo touched || echo absent"] } as never);
      console.log("10 s later:", JSON.stringify(after.stdout));
      expect(after.stdout.trim()).toBe("absent");
      const left = await d.onEnvironmentExecute!({ driverKey: "pcplace", config: cfg, lease, command: "sh",
        args: ["-c", "pgrep -c -x yes || true; pgrep -c -x head || true"], timeoutMs: 0 } as never);
      console.log("left on the PC:", JSON.stringify(left.stdout));
      expect(left.exitCode).toBe(0);
      expect(left.stdout.trim().split("\n")).toEqual(["0", "0"]);
      expect(left.metadata).not.toHaveProperty("outputTruncated");
      // timeoutMs 0 runs under the configured deadline on the PC too.
      const wrapped = await d.onEnvironmentExecute!({ driverKey: "pcplace", config: cfg, lease, command: "sh",
        args: ["-c", "ps -o args= -p $(ps -o ppid= -p $$) | head -c 200"], timeoutMs: 0 } as never);
      console.log("parent:", JSON.stringify(wrapped.stdout));
    } finally {
      await d.onEnvironmentDestroyLease!({ driverKey: "pcplace", providerLeaseId: lease.providerLeaseId, config: cfg } as never);
      console.log("destroyed", lease.providerLeaseId);
    }
  }, 900000);
});
