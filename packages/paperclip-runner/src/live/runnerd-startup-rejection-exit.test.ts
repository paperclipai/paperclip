import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { CodexAppServerDriver, codexSemanticToolSpecs } from "../drivers/codex/codex-app-server-driver.js";
import { createCapabilityRunnerdCodexTransport, defaultCapabilityRunnerdBinary, rejectedInitialCatalogCommand } from "./runnerd-codex-transport.js";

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

it("proves a runner whose run.prepare rejected initial_tool_catalog_capacity stopped promptly", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-catalog-rejection-"));
  const reserved = ["get_identity", "paperclip_search_assigned_tools", "paperclip_call_assigned_tool"]
    .map(name => ({ name, description: "Required", inputSchema: {} }));
  const direct = Array.from(
    { length: 260 - reserved.length - codexSemanticToolSpecs().length },
    (_, i) => ({ name: `direct_${i}`, description: "Optional tool", inputSchema: {} }),
  );
  const identity = {
    runnerInstanceId: "runner-catalog",
    environmentLeaseId: "lease-catalog",
    runId: "00000000-0000-4000-8000-000000000002",
    normalizedSessionId: "session-catalog",
    turnId: "turn-catalog",
    itemId: "item-catalog",
  };
  let bundle: ReturnType<typeof createCapabilityRunnerdCodexTransport> | undefined;
  let pid: number | null = null;
  const driver = new CodexAppServerDriver({
    taskEnvelope: {
      schema: "paperclip.skillless_task.v1",
      objective: "Catalog rejection exit proof.",
      completionContract: { revision: "catalog-v1", criteria: [] },
      constraints: [],
      expectedResultSchema: "paperclip.run_result.v1",
    },
    environment: {},
    dynamicTools: [...reserved, ...direct],
    transportFactory: () => {
      bundle = createCapabilityRunnerdCodexTransport({
        runnerBinary: defaultCapabilityRunnerdBinary(),
        codexCommand: resolve(import.meta.dirname, "../../runner/target/debug/fake-codex-app-server"),
        codexArgs: ["--state-file", join(root, "provider.json")],
        stateDirectory: root,
        prpIdentity: identity,
        closeGraceMs: 10_000,
      });
      return bundle.transport;
    },
  });
  try {
    const startedAt = Date.now();
    const failure = await driver.openSession({
      runId: identity.runId,
      normalizedSessionId: identity.normalizedSessionId,
      workingDirectory: root,
    }).then(() => null, (error: unknown) => error);
    const elapsedMs = Date.now() - startedAt;
    pid = bundle?.evidence().runnerPid ?? null;
    expect(pid).not.toBeNull();
    expect(String(failure)).toContain("initial_tool_catalog_capacity");
    expect((failure as { runnerExitConfirmed?: unknown })?.runnerExitConfirmed).toBe(true);
    expect(rejectedInitialCatalogCommand(failure, identity, { reserved, direct })).toBeTruthy();
    expect(bundle?.transport.runnerExitConfirmed?.()).toBe(true);
    expect(processAbsent(pid!)).toBe(true);
    expect(elapsedMs).toBeLessThan(5_000);
  } finally {
    await bundle?.transport.close().catch(() => undefined);
    if (pid) { try { process.kill(-pid, "SIGKILL"); } catch { /* already stopped */ } }
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
