import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { createCapabilityRunnerdCodexTransport, defaultCapabilityRunnerdBinary } from "./runnerd-codex-transport.js";
import { releaseMaterializedNativeRuntimeSkills } from "../drivers/runtime-context-materializer.js";
import { assignedRuntimeContext } from "../../test/support/runnerd-transport.js";

const REJECTION = "error creating thread: fs sandbox helper failed: bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted";

function processAbsent(pid: number): boolean {
  try { process.kill(pid, 0); return false; } catch { return true; }
}

it.each([
  ["saves an unsettled checkpoint", false],
  // The controller's real remote checkpoint refuses a session with no provider
  // identity, which is exactly the state a rejected session.open leaves.
  ["refuses the checkpoint for lack of a provider identity", true],
])("proves a runner whose provider rejected session.open stopped, when the controller %s", async (_label, refuseCheckpoint) => {
  const root = await mkdtemp(join(tmpdir(), "runner-startup-rejection-"));
  const settlements: string[] = [];
  const bundle = createCapabilityRunnerdCodexTransport({
    runnerBinary: defaultCapabilityRunnerdBinary(),
    codexCommand: resolve(import.meta.dirname, "../../runner/target/debug/fake-codex-app-server"),
    codexArgs: ["--state-file", join(root, "provider.json"), "--reject-thread-start", REJECTION],
    stateDirectory: root,
    controlPlaneRegistration: async authority => {
      await authority.start();
      return {
        release: () => undefined,
        checkpoint: (settlement: "settled" | "unsettled") => {
          settlements.push(settlement);
          if (refuseCheckpoint) throw new Error("runnerd did not report its provider identity");
        },
      };
    },
  });
  let pid: number | null = null;
  try {
    const failure = await bundle.transport.request("thread/start", { cwd: root }).then(() => null, (error: unknown) => error);
    expect(String(failure)).toContain("session.open");
    pid = bundle.evidence().runnerPid;
    expect(pid).not.toBeNull();
    expect(bundle.transport.runnerExitConfirmed?.()).toBe(false);
    // The runner cannot suspend without a session, so close kills it and waits
    // for its exit; the checkpoint is "unsettled" and may be refused.
    await bundle.transport.close().catch(() => undefined);
    expect(settlements).toEqual(["unsettled"]);
    expect(bundle.transport.runnerExitConfirmed?.()).toBe(true);
    expect(processAbsent(pid!)).toBe(true);
  } finally {
    await bundle.transport.close().catch(() => undefined);
    if (pid) { try { process.kill(-pid, "SIGKILL"); } catch { /* already stopped */ } }
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("rematerializes assigned skills for a bootstrap retry after session.open rejection", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-startup-retry-skills-"));
  const skillSource = join(root, "skill-source");
  const instructionSource = join(root, "instruction-source");
  const skillsHome = join(root, "codex-home", "skills");
  const assignedSkill = join(skillsHome, "assigned", "SKILL.md");
  await Promise.all([mkdir(skillSource), mkdir(instructionSource)]);
  await Promise.all([
    writeFile(join(skillSource, "SKILL.md"), "# Assigned\n"),
    writeFile(join(instructionSource, "AGENTS.md"), "Instructions\n"),
  ]);
  const runtimeContext = assignedRuntimeContext(skillSource, instructionSource);
  const prpIdentity = { runnerInstanceId: "runner-1", environmentLeaseId: "lease-1", runId: "run-1",
    normalizedSessionId: "session-1", turnId: "turn-1", itemId: "item-1" };
  const provider = resolve(import.meta.dirname, "../../runner/target/debug/fake-codex-app-server");
  const providerLauncher = join(root, "reject-first-provider.sh");
  const rejectionMarker = join(root, "provider-rejected");
  await writeFile(providerLauncher, `#!/bin/sh
if [ ! -e ${JSON.stringify(rejectionMarker)} ]; then
  : > ${JSON.stringify(rejectionMarker)}
  exec ${JSON.stringify(provider)} "$@" --reject-thread-start ${JSON.stringify(REJECTION)}
fi
exec ${JSON.stringify(provider)} "$@"
`, { mode: 0o700 });
  const attempt = async () => {
    const bundle = createCapabilityRunnerdCodexTransport({
      runnerBinary: defaultCapabilityRunnerdBinary(),
      prpIdentity,
      authorityRunId: prpIdentity.runId,
      codexCommand: providerLauncher,
      codexArgs: ["--state-file", join(root, "provider.json")],
      stateDirectory: root,
      runtimeContext,
      controlPlaneRegistration: async authority => {
        await authority.start();
        return { release: () => undefined };
      },
    });
    const result = await bundle.transport.request("thread/start", { cwd: root }).then(
      response => ({ response, failure: null }),
      (error: unknown) => ({ response: null, failure: error }),
    );
    const runnerPid = bundle.evidence().runnerPid;
    await bundle.transport.close().catch(() => undefined);
    return { ...result, runnerPid };
  };
  try {
    const first = await attempt();
    expect(String(first.failure)).toContain("session.open");
    expect(first.runnerPid).not.toBeNull();
    await expect(readFile(assignedSkill, "utf8")).resolves.toBe("# Assigned\n");
    const control = JSON.parse(await readFile(join(root, "control-plane", "control-plane-state.json"), "utf8"));
    const state = control.state ?? control;
    expect(state.bootstrapHistory.credentialsIssued).toBeGreaterThan(0);
    expect(state.commands.find((command: { type: string }) => command.type === "session.open"))
      .toMatchObject({ status: "failed" });
    const rejectedProvider = JSON.parse(await readFile(join(root, "runner", "codex-provider-state.json"), "utf8"));
    expect(rejectedProvider.startupAttempt).toMatchObject({ definitelyRejected: true });
    const second = await attempt();
    const retryControl = JSON.parse(await readFile(join(root, "control-plane", "control-plane-state.json"), "utf8"));
    const retryState = retryControl.state ?? retryControl;
    expect(retryState.commands.findLast((command: { type: string }) => command.type === "run.prepare"))
      .toMatchObject({ payload: { reconcileRejectedSessionOpen: true } });
    const sessionOpens = retryState.commands.filter((command: { type: string }) => command.type === "session.open");
    expect(sessionOpens).toHaveLength(2);
    expect(sessionOpens[0]).toMatchObject({ status: "failed" });
    expect(sessionOpens[1]).toMatchObject({ status: "completed" });
    expect(sessionOpens[1].commandId).not.toBe(sessionOpens[0].commandId);
    expect(second.failure).toBeNull();
    expect(second.response).toMatchObject({ thread: expect.any(Object) });
    expect(second.runnerPid).not.toBe(first.runnerPid);
    expect(second.runnerPid).not.toBeNull();
    await expect(readFile(assignedSkill, "utf8")).resolves.toBe("# Assigned\n");
  } finally {
    await releaseMaterializedNativeRuntimeSkills(skillsHome).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("gives no exit proof for a runner whose session opened", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-startup-opened-"));
  const bundle = createCapabilityRunnerdCodexTransport({
    runnerBinary: defaultCapabilityRunnerdBinary(),
    codexCommand: resolve(import.meta.dirname, "../../runner/target/debug/fake-codex-app-server"),
    codexArgs: ["--state-file", join(root, "provider.json")],
    stateDirectory: root,
    controlPlaneRegistration: async authority => {
      await authority.start();
      return { release: () => undefined };
    },
  });
  let pid: number | null = null;
  try {
    await bundle.transport.request("thread/start", { cwd: root });
    pid = bundle.evidence().runnerPid;
    await bundle.transport.close().catch(() => undefined);
    // Provider work could follow an opened session; this proof never covers it.
    expect(bundle.transport.runnerExitConfirmed?.()).toBe(false);
  } finally {
    await bundle.transport.close().catch(() => undefined);
    if (pid) { try { process.kill(-pid, "SIGKILL"); } catch { /* already stopped */ } }
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
