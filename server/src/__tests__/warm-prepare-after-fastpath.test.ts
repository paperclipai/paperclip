import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { companies, companySkillRepositorySnapshots, type Db } from "@paperclipai/db";
import {
  clearSandboxGitHubExecutionEnvironmentCacheForTests,
  prepareGitHubExecutionEnvironment,
  type AdapterExecutionTarget,
} from "@paperclipai/adapter-utils/execution-target";
import {
  clearRemoteCodexCliVersionCacheForTests,
  readRemoteCodexModelCliVersion,
} from "../services/native-runtime/codex-model-fallback.js";
import {
  clearAnonymousSandboxGitHubLauncherCacheForTests,
  prepareHeartbeatGitHubLaunchers,
} from "../services/heartbeat-github-launchers.js";
import {
  bindStagedNativeRuntimeSkillAssets,
  type StagedRuntimeSkillAssets,
} from "../services/native-runtime/runtime-skill-preservation.js";
import {
  admittedRuntimeSkills,
  RUNTIME_SKILL_PRESERVATION_SCHEMA,
} from "../services/native-runtime/runtime-skill-preservation-reference.js";
import {
  NATIVE_RUNTIME_ASSET_SCHEMA,
  canonicalNativeRuntimeContextDigest,
  parseNativeExecutionInput,
} from "../vendor/paperclip-runner/index.js";
import { nativeRuntimeContextFixture } from "../services/native-runtime/runtime-context.test-fixture.js";
import { getEmbeddedPostgresTestSupport } from "./helpers/embedded-postgres.js";
import { createWarmTurnPrepareTestHarness } from "./helpers/warm-turn-prepare-cache-fixture.js";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function sandboxTarget(options: {
  environmentId?: string;
  leaseId?: string;
  providerLeaseId?: string;
  remoteCwd?: string;
  execute: ReturnType<typeof vi.fn>;
}): AdapterExecutionTarget {
  return {
    kind: "remote",
    transport: "sandbox",
    environmentId: options.environmentId ?? "env-1",
    leaseId: options.leaseId,
    ...(options.providerLeaseId
      ? { sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: options.providerLeaseId } }
      : {}),
    remoteCwd: options.remoteCwd ?? "/workspace",
    runner: { execute: options.execute },
  } as unknown as AdapterExecutionTarget;
}

describe("warm prepare_after_environment fast-path caches", () => {
  beforeEach(() => {
    clearRemoteCodexCliVersionCacheForTests();
    clearSandboxGitHubExecutionEnvironmentCacheForTests();
    clearAnonymousSandboxGitHubLauncherCacheForTests();
  });

  it("caches verified remote Codex CLI version per sandbox lease across runner instances and never caches failures", async () => {
    const failExecute = vi.fn(async () => {
      throw new Error("transient sandbox error");
    });
    const failedTarget = sandboxTarget({ leaseId: "lease-codex-1", execute: failExecute });
    await expect(readRemoteCodexModelCliVersion({ model: "gpt-6.1-sol", target: failedTarget })).resolves.toBeNull();
    expect(failExecute).toHaveBeenCalledTimes(1);

    const turn1Execute = vi.fn(async (cmd: { command: string }) => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stderr: "",
      stdout: cmd.command === "sh" ? "/opt/paperclip-runner/bin/codex\n" : "codex-cli 0.160.0\n",
    }));
    const turn1Target = sandboxTarget({ leaseId: "lease-codex-1", providerLeaseId: "sbx-codex-1", execute: turn1Execute });
    await expect(readRemoteCodexModelCliVersion({ model: "gpt-6.1-sol", target: turn1Target })).resolves.toBe("0.160.0");
    expect(turn1Execute).toHaveBeenCalledTimes(2);

    const turn2Execute = vi.fn(async () => {
      throw new Error("should not execute on warm lease hit");
    });
    const turn2Target = sandboxTarget({ leaseId: "lease-codex-rotated-row", providerLeaseId: "sbx-codex-1", execute: turn2Execute });
    await expect(readRemoteCodexModelCliVersion({ model: "gpt-6.2-sol", target: turn2Target })).resolves.toBe("0.160.0");
    expect(turn2Execute).not.toHaveBeenCalled();

    const newLeaseExecute = vi.fn(async (cmd: { command: string }) => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stderr: "",
      stdout: cmd.command === "sh" ? "/opt/paperclip-runner/bin/codex\n" : "codex-cli 0.177.4\n",
    }));
    const newLeaseTarget = sandboxTarget({ leaseId: "lease-codex-2", providerLeaseId: "sbx-codex-2", execute: newLeaseExecute });
    await expect(readRemoteCodexModelCliVersion({ model: "gpt-6.2-sol", target: newLeaseTarget })).resolves.toBe("0.177.4");
    expect(newLeaseExecute).toHaveBeenCalledTimes(2);
  });

  it("caches managed sandbox GitHub execution environment per lease while preserving fresh per-turn env and bypassing hostCredentials", async () => {
    const probeStdout =
      "\0PAPERCLIP_GIT_CONTEXT_V1\0" +
      "PAPERCLIP_RUNNER_NETWORK_ROOT\0/etc/resolv.conf\0" +
      "PAPERCLIP_GIT_METADATA_ROOT\0/workspace/.git\0" +
      "\0PAPERCLIP_GIT_CONTEXT_END\0";
    const turn1Execute = vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stderr: "",
      stdout: probeStdout,
    }));
    const env1 = await prepareGitHubExecutionEnvironment({
      target: sandboxTarget({ leaseId: "lease-gh-1", providerLeaseId: "sbx-gh-1", execute: turn1Execute }),
      cwd: "/local",
      env: { TURN_ID: "turn-1" },
      hostCredentials: false,
      networkAccess: true,
    });
    expect(turn1Execute).toHaveBeenCalledTimes(1);
    expect(env1.TURN_ID).toBe("turn-1");
    expect(env1.PAPERCLIP_GIT_METADATA_ROOTS).toBe(JSON.stringify(["/workspace/.git"]));
    expect(env1.PAPERCLIP_RUNNER_NETWORK_ROOTS).toBe(JSON.stringify(["/etc/resolv.conf"]));

    const turn2Execute = vi.fn(async () => {
      throw new Error("should not re-probe managed sandbox on warm lease hit");
    });
    const env2 = await prepareGitHubExecutionEnvironment({
      target: sandboxTarget({ leaseId: "lease-gh-rotated-row", providerLeaseId: "sbx-gh-1", execute: turn2Execute }),
      cwd: "/local",
      env: { TURN_ID: "turn-2" },
      hostCredentials: false,
      networkAccess: false,
    });
    expect(turn2Execute).not.toHaveBeenCalled();
    expect(env2.TURN_ID).toBe("turn-2");
    expect(env2.PAPERCLIP_RUNNER_NETWORK_ACCESS).toBe("disabled");
    expect(env2.PAPERCLIP_GIT_METADATA_ROOTS).toBe(JSON.stringify(["/workspace/.git"]));

    const hostExecute = vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stderr: "",
      stdout: "\0PAPERCLIP_GIT_CONTEXT_V1\0PAPERCLIP_GITHUB_HOST_HOME\0/home/dev\0\0PAPERCLIP_GIT_CONTEXT_END\0",
    }));
    const hostEnv = await prepareGitHubExecutionEnvironment({
      target: sandboxTarget({ leaseId: "lease-gh-1", execute: hostExecute }),
      cwd: "/local",
      env: { TURN_ID: "turn-3" },
      hostCredentials: true,
      networkAccess: true,
    });
    expect(hostExecute).toHaveBeenCalledTimes(1);
    expect(hostEnv.PAPERCLIP_GITHUB_HOST_HOME).toBe("/home/dev");
  });

  it("caches anonymous sandbox GitHub launcher env delta per warm lease while preserving fresh per-turn env", async () => {
    const turn1Execute = vi.fn(async (cmd: { stdin?: string }) => {
      const markers = cmd.stdin?.match(/<<'PAPERCLIP_TEXT_/g) ?? [];
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        stderr: "",
        stdout: markers.length > 0
          ? markers.map(() => JSON.stringify({ uploaded: true })).join("\n") + "\n"
          : "/usr/local/bin:/usr/bin:/bin\n",
      };
    });
    const res1 = await prepareHeartbeatGitHubLaunchers({
      native: true,
      githubConfigured: false,
      agentId: "agent-1",
      runId: "run-1",
      target: sandboxTarget({ leaseId: "lease-launch-1", providerLeaseId: "sbx-launch-1", execute: turn1Execute }),
      cwd: "/workspace",
      env: { PATH: "/usr/bin:/bin", TURN_MARKER: "t1" },
      brokerUrl: "",
      createBrokerToken: () => "",
    });
    expect(turn1Execute).toHaveBeenCalled();
    expect(res1.cleanupLocation).toBeNull();
    expect(res1.env.TURN_MARKER).toBe("t1");
    expect(res1.env.PATH).toContain("anonymous-agent-1-");

    const turn2Execute = vi.fn(async () => {
      throw new Error("should not restage anonymous launchers on warm lease hit");
    });
    const res2 = await prepareHeartbeatGitHubLaunchers({
      native: true,
      githubConfigured: false,
      agentId: "agent-1",
      runId: "run-2",
      target: sandboxTarget({ leaseId: "lease-launch-rotated-row", providerLeaseId: "sbx-launch-1", execute: turn2Execute }),
      cwd: "/workspace",
      env: { PATH: "/usr/bin:/bin", TURN_MARKER: "t2" },
      brokerUrl: "",
      createBrokerToken: () => "",
    });
    expect(turn2Execute).not.toHaveBeenCalled();
    expect(res2.cleanupLocation).toBeNull();
    expect(res2.env.TURN_MARKER).toBe("t2");
    expect(res2.env.PATH).toBe(res1.env.PATH);
  });
});

const embeddedSupport = await getEmbeddedPostgresTestSupport();
const describeEmbedded = embeddedSupport.supported ? describe : describe.skip;

describeEmbedded("bindStagedNativeRuntimeSkillAssets batched FOR UPDATE locking", () => {
  let harness: Awaited<ReturnType<typeof createWarmTurnPrepareTestHarness>>;

  beforeAll(async () => {
    harness = await createWarmTurnPrepareTestHarness("warm-prepare-after-fastpath-");
  }, 90_000);

  afterAll(async () => {
    await harness?.cleanup();
  });

  it("locks all 5 preserved skill package snapshots in 1 FOR UPDATE query and fails closed if any snapshot is non-durable", async () => {
    const { db } = harness;
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Skill Lock Co",
      issuePrefix: `SL${companyId.slice(0, 4).toUpperCase()}`,
    });

    const skills = Array.from({ length: 5 }, (_, i) => {
      const content = `# Skill ${i}\n`;
      const fileSha = sha256(content);
      const files = [{ path: "SKILL.md", sha256: fileSha, mode: 0o444, size: Buffer.byteLength(content) }];
      const digest = sha256(JSON.stringify(files));
      const manifestText = JSON.stringify({
        schema: "paperclip.runtime-asset-manifest.v1",
        digest,
        fileCount: 1,
        totalBytes: Buffer.byteLength(content),
        files,
      });
      const manifestDigest = sha256(manifestText);
      const packageContentHash = sha256(`pkg-${i}`);
      return {
        key: `skill-${i}`,
        runtimeName: `skill-${i}`,
        manifestText,
        packageContentHash,
        bundle: {
          schema: NATIVE_RUNTIME_ASSET_SCHEMA,
          rootPath: `/tmp/bundles/${digest}`,
          digest,
          manifestDigest,
          fileCount: 1,
          totalBytes: Buffer.byteLength(content),
        },
      };
    });

    const snapshotRows = await db.insert(companySkillRepositorySnapshots).values(
      skills.map((skill) => ({
        companyId,
        contentHash: skill.packageContentHash,
        fileCount: 1,
        totalBytes: skill.bundle.totalBytes,
        storage: {
          provider: "s3" as const,
          objectKey: `skills/${skill.packageContentHash}.tar.gz`,
          durable: true,
        } as never,
      })),
    ).returning();

    const context = nativeRuntimeContextFixture();
    context.skills = skills.map((s) => ({
      key: s.key,
      runtimeName: s.runtimeName,
      versionId: null,
      bundle: s.bundle,
    }));
    context.aggregateDigest = canonicalNativeRuntimeContextDigest(context);
    const execution = parseNativeExecutionInput({
      schema: "paperclip.native-execution-input.v3",
      binding: { companyId, runId, agentId, issueId, executionWorkspaceId: runId },
      task: { identifier: "SL-1", title: "Lock skills", description: null, prompt: "Lock skills", workMode: "standard" },
      workspace: { cwd: "/tmp", repoUrl: null, repoRef: null, branchName: null },
      session: { normalizedSessionId: null, driverKind: "codex_app_server", protocolVersion: 1, lifecyclePolicy: { mode: "warm", idleTimeoutMs: 300_000 } },
      provider: { kind: "codex", model: null },
      completionContract: {
        id: "contract",
        sha256: "saved",
        schemaVersion: "paperclip.completion-contract.v1",
        contract: { revision: "1", objective: "Lock skills", criteria: [{ id: "lock", requirement: "Lock skills" }] },
      },
      interactionResponses: [],
      credentialBindings: [],
      executionMode: "default",
      planningContext: null,
      runtimeContext: context,
    });

    const admitted = admittedRuntimeSkills({
      id: runId,
      companyId,
      agentId,
      nativeIssueId: issueId,
      runnerProfileJson: { nativeExecutionInput: execution },
    });

    const staged: StagedRuntimeSkillAssets = {
      inputDigest: admitted.inputDigest,
      receipt: {
        schema: RUNTIME_SKILL_PRESERVATION_SCHEMA,
        inputDigest: admitted.inputDigest,
        bindingDigest: admitted.bindingDigest,
        assets: skills.map((s, i) => ({
          key: s.key,
          runtimeName: s.runtimeName,
          bundle: s.bundle,
          manifestText: s.manifestText,
          packageSnapshotId: snapshotRows[i]!.id,
          packageContentHash: s.packageContentHash,
        })),
      },
    };

    let selectCount = 0;
    await db.transaction(async (tx) => {
      const origSelect = tx.select.bind(tx);
      (tx as unknown as { select: typeof origSelect }).select = ((...args: Parameters<typeof origSelect>) => {
        selectCount += 1;
        return origSelect(...args);
      }) as typeof origSelect;
      const bound = await bindStagedNativeRuntimeSkillAssets(tx as unknown as Db, {
        companyId,
        agentId,
        runId,
        issueId,
        execution,
        staged,
      });
      expect(bound?.assets).toHaveLength(5);
    });
    expect(selectCount).toBe(1);

    const brokenStaged: StagedRuntimeSkillAssets = {
      ...staged,
      receipt: {
        ...staged.receipt,
        assets: staged.receipt.assets.map((asset, i) =>
          i === 4 ? { ...asset, packageContentHash: sha256("tampered") } : asset,
        ),
      },
    };
    await expect(
      db.transaction((tx) =>
        bindStagedNativeRuntimeSkillAssets(tx as unknown as Db, {
          companyId,
          agentId,
          runId,
          issueId,
          execution,
          staged: brokenStaged,
        }),
      ),
    ).rejects.toThrow("runtime_skill_package_not_durable");
  }, 60_000);
});
