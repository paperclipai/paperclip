import nodeFs, { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { RunnerLaunchPreparationStore } from "./runner-launch-preparation-store.js";
import { createRunnerProviderLaunch, runnerLaunchRequirementsDigest, runnerProviderLaunchRequirements, validatePreparedRunnerLaunch } from "./runner-provider-launch.js";
import { canonicalNativeRuntimeContextDigest } from "../contracts/runtime-context.js";
import { assignedRuntimeContext } from "../../test/support/runnerd-transport.js";

function preparation(runId: string) {
  const requirements = runnerProviderLaunchRequirements({ provider: "codex" },
    { runnerInstanceId: "runner", environmentLeaseId: "lease", normalizedSessionId: "session", runId,
      turnId: `turn-${runId}`, itemId: `item-${runId}` }, { model: "selected" }, null, "Core instructions");
  return { requirements, prepared: { configurationId: runId, requirementsDigest: runnerLaunchRequirementsDigest(requirements),
    provider: createRunnerProviderLaunch(requirements, { options: { codexArgs: [] }, root: "/guest/state", cwd: "/guest/work",
      codexHome: "/guest/.codex", codexCommand: "/guest/codex", providerNodeCommand: "", opencodeProxyPath: "", acpxSidecarPath: "" }) } };
}

function acpxPreparation(runId: string) {
  const requirements = runnerProviderLaunchRequirements({ provider: "acpx", acpxAgent: "claude" },
    { runnerInstanceId: "runner", environmentLeaseId: "lease", normalizedSessionId: "session", runId,
      turnId: `turn-${runId}`, itemId: `item-${runId}` }, { model: "selected" }, null, "Core instructions");
  return { requirements, prepared: { configurationId: `acpx-${runId}`, requirementsDigest: runnerLaunchRequirementsDigest(requirements),
    provider: createRunnerProviderLaunch(requirements, { options: {}, root: "/guest/state", cwd: "/guest/work",
      codexHome: "/guest/.codex", codexCommand: "", providerNodeCommand: "/guest/node", opencodeProxyPath: "", acpxSidecarPath: "/guest/acpx.cjs" }) } };
}

it("retains only the two latest exact preparation records across restart", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-preparation-store-"));
  try {
    const store = new RunnerLaunchPreparationStore(root);
    const first = preparation("first"), second = preparation("second"), third = preparation("third");
    for (const [entry, active] of [[first, first], [second, first], [third, second]] as const)
      store.save(entry.requirements, entry.prepared, active.requirements.identity);
    const restored = new RunnerLaunchPreparationStore(root);
    expect(restored.load(first.requirements.identity)).toBeUndefined();
    expect(restored.load(second.requirements.identity)).toEqual(second);
    expect(restored.load(third.requirements.identity)).toEqual(third);
    expect(restored.load({ ...third.requirements.identity, environmentLeaseId: "other" })).toBeUndefined();
    if (process.platform !== "win32") expect(statSync(join(root, "launch-preparation.json")).mode & 0o777).toBe(0o600);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("rejects changed requirements or prepared configurations for the same identity", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-preparation-conflict-"));
  try {
    const store = new RunnerLaunchPreparationStore(root);
    const { requirements, prepared } = preparation("run");
    store.save(requirements, prepared, requirements.identity);
    expect(() => store.save(requirements, { ...prepared, configurationId: "changed" }, requirements.identity))
      .toThrow("runner_prepared_launch_recovery_changed");
    const changed = { ...requirements, instructions: "Changed instructions" };
    expect(() => store.save(changed, { ...prepared, requirementsDigest: runnerLaunchRequirementsDigest(changed),
      provider: { ...prepared.provider, instructions: "Changed instructions" } }, requirements.identity))
      .toThrow("runner_prepared_launch_recovery_changed");
    expect(store.load(requirements.identity)).toEqual({ requirements, prepared });
    const replacement = {
      ...prepared,
      configurationId: "replaced",
      provider: { ...prepared.provider, cwd: "/guest/work-2" },
    };
    store.save(requirements, replacement, requirements.identity, { replaceExisting: true });
    expect(store.load(requirements.identity)).toEqual({ requirements, prepared: replacement });
    expect(JSON.parse(readFileSync(join(root, "launch-preparation.json"), "utf8")).entries).toHaveLength(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("fails closed on corrupt or unsupported recovery metadata", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-preparation-corrupt-"));
  try {
    const store = new RunnerLaunchPreparationStore(root);
    const { requirements, prepared } = preparation("run");
    store.save(requirements, prepared, requirements.identity);
    const path = join(root, "launch-preparation.json");
    const contents = JSON.parse(readFileSync(path, "utf8"));
    contents.entries[0].prepared.requirementsDigest = `sha256:${"0".repeat(64)}`;
    writeFileSync(path, JSON.stringify(contents));
    expect(() => store.load(requirements.identity)).toThrow();
    writeFileSync(path, JSON.stringify({ ...contents, schema: "unsupported" }));
    expect(() => store.load(requirements.identity)).toThrow("runner_launch_recovery_requirements_unavailable");
    writeFileSync(path, "{");
    expect(() => store.load(requirements.identity)).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("keeps the active run when multiple new attachment attempts fail", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-preparation-active-"));
  try {
    const store = new RunnerLaunchPreparationStore(root);
    const active = preparation("active");
    store.save(active.requirements, active.prepared, active.requirements.identity);
    for (const runId of ["failed-first", "failed-second", "failed-third"]) {
      const entry = preparation(runId);
      store.save(entry.requirements, entry.prepared, active.requirements.identity);
    }
    expect(store.load(active.requirements.identity)).toEqual(active);
    expect(JSON.parse(readFileSync(join(root, "launch-preparation.json"), "utf8")).entries).toHaveLength(2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("serializes concurrent saveAsync calls on the same directory without losing entries or calling fsyncSync", async () => {
  const root = mkdtempSync(join(tmpdir(), "runner-preparation-concurrent-async-"));
  const fsyncSpy = vi.spyOn(nodeFs, "fsyncSync");
  syncBuiltinESMExports();
  try {
    const store = new RunnerLaunchPreparationStore(root);
    const first = preparation("first");
    const second = preparation("second");
    await Promise.all([
      store.saveAsync(first.requirements, first.prepared, first.requirements.identity),
      store.saveAsync(second.requirements, second.prepared, first.requirements.identity),
    ]);
    expect(fsyncSpy).not.toHaveBeenCalled();
    expect(store.load(first.requirements.identity)).toEqual(first);
    expect(store.load(second.requirements.identity)).toEqual(second);
    expect(JSON.parse(readFileSync(join(root, "launch-preparation.json"), "utf8")).entries).toHaveLength(2);
  } finally {
    fsyncSpy.mockRestore();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  }
});

it("retargets a compatible same-session entry when expectedConfigurationId matches and rejects mismatched lineage or configuration", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-preparation-retarget-"));
  try {
    const store = new RunnerLaunchPreparationStore(root);
    const prime = preparation("run-1");
    store.save(prime.requirements, prime.prepared, prime.requirements.identity);

    const nextIdentity = {
      ...prime.requirements.identity,
      runId: "run-4",
      turnId: "turn-run-4",
      itemId: "item-run-4",
    };
    expect(store.load(nextIdentity)).toBeUndefined();
    expect(store.load(nextIdentity, "wrong-config")).toBeUndefined();
    expect(store.load({ ...nextIdentity, normalizedSessionId: "other-session" }, prime.prepared.configurationId)).toBeUndefined();

    const retargeted = store.load(nextIdentity, prime.prepared.configurationId);
    expect(retargeted).toBeDefined();
    expect(retargeted?.requirements.identity).toEqual(nextIdentity);
    expect(retargeted?.prepared.configurationId).toBe(prime.prepared.configurationId);
    expect(retargeted?.prepared.requirementsDigest).toBe(runnerLaunchRequirementsDigest(retargeted!.requirements));

    const acpxRoot = mkdtempSync(join(tmpdir(), "runner-preparation-retarget-acpx-"));
    try {
      const acpxStore = new RunnerLaunchPreparationStore(acpxRoot);
      const acpxPrime = acpxPreparation("run-1");
      expect(acpxPrime.prepared.provider.runId).toBe("run-1");
      acpxStore.save(acpxPrime.requirements, acpxPrime.prepared, acpxPrime.requirements.identity);
      const retargetedAcpx = acpxStore.load(nextIdentity, acpxPrime.prepared.configurationId);
      expect(retargetedAcpx).toBeDefined();
      expect(retargetedAcpx?.requirements.identity).toEqual(nextIdentity);
      expect(retargetedAcpx?.prepared.provider.runId).toBe("run-4");
      expect(() => validatePreparedRunnerLaunch(retargetedAcpx!.requirements, retargetedAcpx!.prepared)).not.toThrow();

      // Saving a new configuration C while run-4 (reusing run-1's configuration without an exact disk entry)
      // is active preserves run-4's recovery record alongside C!
      const runC = acpxPreparation("run-5");
      acpxStore.save(runC.requirements, runC.prepared, nextIdentity, {
        activeConfigurationId: acpxPrime.prepared.configurationId,
      });
      const preservedB = acpxStore.load(nextIdentity);
      expect(preservedB).toBeDefined();
      expect(preservedB?.requirements.identity).toEqual(nextIdentity);
      expect(preservedB?.prepared.configurationId).toBe(acpxPrime.prepared.configurationId);
      expect(preservedB?.prepared.provider.runId).toBe("run-4");
      expect(acpxStore.load(runC.requirements.identity)?.prepared.configurationId).toBe(runC.prepared.configurationId);

      // Loading with a newer recordedRuntimeContext (e.g. after an MCP-only cached attach) retargets MCP binding cleanly!
      const mcpRoot = mkdtempSync(join(tmpdir(), "runner-preparation-retarget-mcp-"));
      try {
        const mcpStore = new RunnerLaunchPreparationStore(mcpRoot);
        const ctx1 = assignedRuntimeContext("/guest/skills", "/guest/instructions");
        const mcpReqs1 = runnerProviderLaunchRequirements(
          { provider: "acpx", acpxAgent: "claude" },
          acpxPrime.requirements.identity,
          { model: "selected" },
          ctx1,
          "Core instructions",
        );
        const mcpPrep1 = {
          configurationId: "cfg-mcp-1",
          requirementsDigest: runnerLaunchRequirementsDigest(mcpReqs1),
          provider: createRunnerProviderLaunch(mcpReqs1, {
            options: {},
            root: "/guest/state",
            cwd: "/guest/work",
            codexHome: "/guest/.codex",
            codexCommand: "",
            providerNodeCommand: "/guest/node",
            opencodeProxyPath: "",
            acpxSidecarPath: "/guest/acpx.cjs",
          }),
        };
        mcpStore.save(mcpReqs1, mcpPrep1, mcpReqs1.identity);
        const { aggregateDigest: _oldAgg, ...ctxBase } = ctx1;
        const nextMcpBase = {
          ...ctxBase,
          mcp: { assignmentSetId: "assigned-2", digest: "1".repeat(64), bindingId: "binding-2" },
        };
        const ctx2 = { ...nextMcpBase, aggregateDigest: canonicalNativeRuntimeContextDigest(nextMcpBase) };
        const retargetedMcp = mcpStore.load(nextIdentity, "cfg-mcp-1", ctx2);
        expect(retargetedMcp?.requirements.runtimeContext?.mcp.bindingId).toBe("binding-2");
        expect((retargetedMcp?.prepared.provider.runtimeContext as { mcp: { bindingId: string } }).mcp.bindingId).toBe("binding-2");
        expect(() => validatePreparedRunnerLaunch(retargetedMcp!.requirements, retargetedMcp!.prepared)).not.toThrow();
      } finally {
        rmSync(mcpRoot, { recursive: true, force: true });
      }
    } finally {
      rmSync(acpxRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
