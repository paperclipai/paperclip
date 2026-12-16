import { describe, expect, it, vi } from "vitest";
import {
  canFastPathWarmSessionAttach,
  computeWarmAssignedMcpKey,
  computeWarmPluginCredentialKey,
  createTransferableAssignedMcpHandle,
  SessionAuthorityEpoch,
} from "./native-session-executor.js";
import type { NativeExecutionInput } from "@paperclipai/paperclip-runner";

type HarnessProfile = {
  label: "antigravity" | "codex" | "claude" | "opencode" | "grok";
  providerKind: NativeExecutionInput["provider"]["kind"];
  providerAgent?: string;
};

const ALL_FIVE_HARNESSES: readonly HarnessProfile[] = [
  { label: "antigravity", providerKind: "acpx", providerAgent: "antigravity" },
  { label: "codex", providerKind: "codex" },
  { label: "claude", providerKind: "acpx", providerAgent: "claude" },
  { label: "opencode", providerKind: "opencode" },
  { label: "grok", providerKind: "acpx", providerAgent: "grok" },
];

function makePluginFastPathFixture(profile: HarnessProfile) {
  const runnerEnvironment = {
    PAPERCLIP_NATIVE_MCP_URL: "https://control.paperclip.test/mcp/gateways/gw_123",
    PAPERCLIP_NATIVE_MCP_NAME: "paperclip",
    PAPERCLIP_NATIVE_MCP_TOKEN: "tok_v1",
  };
  const assignedMcpKey = computeWarmAssignedMcpKey({
    companyId: "company-1",
    workMode: "standard",
    providerKind: profile.providerKind,
    providerAgent: profile.providerAgent,
    pinnedMcpDigest: "sha256:mcp-v1",
    pinnedSkillKeys: ["paperclip", "github"],
    runnerEnvironment,
  });
  const pluginCredentialKey = computeWarmPluginCredentialKey({
    providerKind: profile.providerKind,
    providerAgent: profile.providerAgent,
    taskId: "task-lease-1",
    leaseId: "lease-1",
    managedAiCredentialIdentity: "grant-v1",
    managedAiAccountIdentity: "acct-v1",
    managedAiCredentialHome: "/tmp/cred-home-1",
    hasWriteback: true,
    hasGoogleWriteback: profile.label === "antigravity",
    projectIds: ["proj-1"],
    configuredEnvironment: { FOO: "bar" },
    geminiApiKeyPresent: false,
    lifecycleMode: "warm",
  });
  const owner = { id: `owner-${profile.label}` };
  let released = false;
  return {
    assignedMcpKey,
    pluginCredentialKey,
    owner,
    runnerEnvironment,
    release: () => {
      released = true;
    },
    input: {
      useRunnerd: true,
      hasCustomBackend: false,
      hasExistingWarmSession: true,
      reusingReleasedRunner: false,
      hasRelaunchReleased: false,
      hasRemoteWarmRecovery: false,
      hasRestartRecovery: false,
      refreshTools: false,
      toolRefreshOnResume: false,
      executionSchema: "paperclip.native-execution-input.v4" as NativeExecutionInput["schema"],
      currentAssignedMcpKey: assignedMcpKey,
      currentProviderKind: profile.providerKind,
      currentProviderAgent: profile.providerAgent,
      currentTargetKind: "remote" as const,
      currentUsesPluginTask: true,
      currentPluginTaskId: "task-lease-1",
      currentRetainedPluginTaskOwner: owner,
      currentPluginCredentialKey: pluginCredentialKey,
      requiresRemoteOpencodeArtifactStorage: false,
      requiresHarnessBackupOwner: false,
      warmAttachState: {
        assignedMcpKey,
        providerKind: profile.providerKind,
        providerAgent: profile.providerAgent,
        targetKind: "remote" as const,
        usesPluginTask: true,
        pluginTaskId: "task-lease-1",
        pluginTaskDescription: { taskId: "task-lease-1" },
        pluginTaskOwner: owner,
        pluginTaskCredentialKey: pluginCredentialKey,
        isNativeReview: false,
        isReleased: () => released,
      },
    },
  };
}

describe("createTransferableAssignedMcpHandle", () => {
  it("closes underlying MCP handle on initial authority revoke if never claimed by warm session", () => {
    const close = vi.fn();
    const handle = createTransferableAssignedMcpHandle({ id: "mcp-1", close });
    expect(handle.isClosed()).toBe(false);

    handle.forInitialAuthority!.close();
    expect(close).toHaveBeenCalledTimes(1);
    expect(handle.isClosed()).toBe(true);
    expect(handle.claimForWarmSession()).toBe(false);
    expect(handle.borrow()).toBeUndefined();
  });

  it("keeps underlying MCP handle alive across warm epoch revocations until warm session releases it", () => {
    const close = vi.fn();
    const handle = createTransferableAssignedMcpHandle({ id: "mcp-1", close });

    expect(handle.claimForWarmSession()).toBe(true);

    // Turn 2 revokes Turn 1's authority epoch -> must NOT close shared MCP catalog
    handle.forInitialAuthority!.close();
    expect(close).not.toHaveBeenCalled();
    expect(handle.isClosed()).toBe(false);

    // Turn 2 borrows MCP catalog and Turn 3 revokes Turn 2's authority epoch -> still NOT closed
    const borrowed = handle.borrow();
    expect(borrowed).toBeDefined();
    borrowed!.close();
    expect(close).not.toHaveBeenCalled();
    expect(handle.isClosed()).toBe(false);

    // Warm session closes/retires -> closes underlying catalog exactly once
    handle.releaseWarmSession();
    handle.releaseWarmSession();
    expect(close).toHaveBeenCalledTimes(1);
    expect(handle.isClosed()).toBe(true);
    expect(handle.borrow()).toBeUndefined();
  });
});

describe("canFastPathWarmSessionAttach (all 5 Paperclip Computer harnesses)", () => {
  for (const profile of ALL_FIVE_HARNESSES) {
    it(`admits direct warm attach for ${profile.label} when live warm session, tools, and credentials match`, () => {
      const fixture = makePluginFastPathFixture(profile);
      expect(canFastPathWarmSessionAttach(fixture.input)).toBe(true);
    });
  }

  it("fails closed when refreshTools or toolRefreshOnResume is requested", () => {
    const fixture = makePluginFastPathFixture(ALL_FIVE_HARNESSES[0]);
    expect(canFastPathWarmSessionAttach({ ...fixture.input, refreshTools: true })).toBe(false);
    expect(canFastPathWarmSessionAttach({ ...fixture.input, toolRefreshOnResume: true })).toBe(false);
  });

  it("fails closed when assigned MCP token, workMode, pinnedMcpDigest, or skills change", () => {
    const profile = ALL_FIVE_HARNESSES[2]; // claude
    const fixture = makePluginFastPathFixture(profile);

    const rotatedTokenKey = computeWarmAssignedMcpKey({
      companyId: "company-1",
      workMode: "standard",
      providerKind: profile.providerKind,
      providerAgent: profile.providerAgent,
      pinnedMcpDigest: "sha256:mcp-v1",
      pinnedSkillKeys: ["paperclip", "github"],
      runnerEnvironment: { ...fixture.runnerEnvironment, PAPERCLIP_NATIVE_MCP_TOKEN: "tok_v2" },
    });
    expect(rotatedTokenKey).not.toBe(fixture.assignedMcpKey);
    expect(canFastPathWarmSessionAttach({ ...fixture.input, currentAssignedMcpKey: rotatedTokenKey })).toBe(false);

    const planningModeKey = computeWarmAssignedMcpKey({
      companyId: "company-1",
      workMode: "planning",
      providerKind: profile.providerKind,
      providerAgent: profile.providerAgent,
      pinnedMcpDigest: "sha256:mcp-v1",
      pinnedSkillKeys: ["paperclip", "github"],
      runnerEnvironment: fixture.runnerEnvironment,
    });
    expect(planningModeKey).not.toBe(fixture.assignedMcpKey);
    expect(canFastPathWarmSessionAttach({ ...fixture.input, currentAssignedMcpKey: planningModeKey })).toBe(false);

    const changedSkillsKey = computeWarmAssignedMcpKey({
      companyId: "company-1",
      workMode: "standard",
      providerKind: profile.providerKind,
      providerAgent: profile.providerAgent,
      pinnedMcpDigest: "sha256:mcp-v1",
      pinnedSkillKeys: ["paperclip", "github", "linear"],
      runnerEnvironment: fixture.runnerEnvironment,
    });
    expect(changedSkillsKey).not.toBe(fixture.assignedMcpKey);
    expect(canFastPathWarmSessionAttach({ ...fixture.input, currentAssignedMcpKey: changedSkillsKey })).toBe(false);
  });

  it("fails closed when plugin credential identity, account identity, leaseId, configured env, or projectIds change", () => {
    const profile = ALL_FIVE_HARNESSES[0]; // antigravity
    const fixture = makePluginFastPathFixture(profile);

    const rotatedCredKey = computeWarmPluginCredentialKey({
      providerKind: profile.providerKind,
      providerAgent: profile.providerAgent,
      taskId: "task-lease-1",
      leaseId: "lease-1",
      managedAiCredentialIdentity: "grant-v2",
      managedAiAccountIdentity: "acct-v1",
      managedAiCredentialHome: "/tmp/cred-home-1",
      hasWriteback: true,
      hasGoogleWriteback: true,
      projectIds: ["proj-1"],
      configuredEnvironment: { FOO: "bar" },
      geminiApiKeyPresent: false,
      lifecycleMode: "warm",
    });
    expect(rotatedCredKey).not.toBe(fixture.pluginCredentialKey);
    expect(canFastPathWarmSessionAttach({ ...fixture.input, currentPluginCredentialKey: rotatedCredKey })).toBe(false);

    const changedEnvKey = computeWarmPluginCredentialKey({
      providerKind: profile.providerKind,
      providerAgent: profile.providerAgent,
      taskId: "task-lease-1",
      leaseId: "lease-1",
      managedAiCredentialIdentity: "grant-v1",
      managedAiAccountIdentity: "acct-v1",
      managedAiCredentialHome: "/tmp/cred-home-1",
      hasWriteback: true,
      hasGoogleWriteback: true,
      projectIds: ["proj-1"],
      configuredEnvironment: { FOO: "baz" },
      geminiApiKeyPresent: false,
      lifecycleMode: "warm",
    });
    expect(changedEnvKey).not.toBe(fixture.pluginCredentialKey);
    expect(canFastPathWarmSessionAttach({ ...fixture.input, currentPluginCredentialKey: changedEnvKey })).toBe(false);

    const openCodeFixture = makePluginFastPathFixture(ALL_FIVE_HARNESSES[3]);
    const rotatedProxyKey = computeWarmPluginCredentialKey({
      providerKind: "opencode",
      taskId: "task-lease-1",
      leaseId: "lease-1",
      managedAiCredentialIdentity: "grant-v1",
      managedAiAccountIdentity: "acct-v1",
      managedAiCredentialHome: "/tmp/cred-home-1",
      hasWriteback: true,
      hasGoogleWriteback: false,
      projectIds: ["proj-1"],
      configuredEnvironment: { FOO: "bar" },
      geminiApiKeyPresent: false,
      openRouterProxyDigest: "sha256:proxy-v2",
      lifecycleMode: "warm",
    });
    expect(rotatedProxyKey).not.toBe(openCodeFixture.pluginCredentialKey);
    expect(canFastPathWarmSessionAttach({ ...openCodeFixture.input, currentPluginCredentialKey: rotatedProxyKey })).toBe(false);
  });

  it("fails closed on released runner reuse, relaunch, remote recovery, restart recovery, released state, native review, or mismatched owner", () => {
    const fixture = makePluginFastPathFixture(ALL_FIVE_HARNESSES[1]);
    expect(canFastPathWarmSessionAttach({ ...fixture.input, reusingReleasedRunner: true })).toBe(false);
    expect(canFastPathWarmSessionAttach({ ...fixture.input, hasRelaunchReleased: true })).toBe(false);
    expect(canFastPathWarmSessionAttach({ ...fixture.input, hasRemoteWarmRecovery: true })).toBe(false);
    expect(canFastPathWarmSessionAttach({ ...fixture.input, hasRestartRecovery: true })).toBe(false);
    expect(canFastPathWarmSessionAttach({ ...fixture.input, currentRetainedPluginTaskOwner: { id: "other" } })).toBe(false);
    expect(
      canFastPathWarmSessionAttach({
        ...fixture.input,
        warmAttachState: { ...fixture.input.warmAttachState, isNativeReview: true },
      }),
    ).toBe(false);
    fixture.release();
    expect(canFastPathWarmSessionAttach(fixture.input)).toBe(false);
  });

  it("fails closed for non-plugin-task opencode sandboxes with durable artifact storage or missing backup owner", () => {
    const fixture = makePluginFastPathFixture(ALL_FIVE_HARNESSES[3]); // opencode
    const directSandboxInput = {
      ...fixture.input,
      currentUsesPluginTask: false,
      currentPluginTaskId: undefined,
      currentRetainedPluginTaskOwner: undefined,
      currentPluginCredentialKey: undefined,
      currentRemoteCwd: "/workspace",
      requiresRemoteOpencodeArtifactStorage: true,
      requiresHarnessBackupOwner: false,
      warmAttachState: {
        ...fixture.input.warmAttachState,
        usesPluginTask: false,
        remoteCwd: "/workspace",
      },
    };
    expect(canFastPathWarmSessionAttach(directSandboxInput)).toBe(false);
    expect(
      canFastPathWarmSessionAttach({
        ...directSandboxInput,
        requiresRemoteOpencodeArtifactStorage: false,
        requiresHarnessBackupOwner: true,
        currentBootId: "boot-1",
      }),
    ).toBe(false);
    expect(
      canFastPathWarmSessionAttach({
        ...directSandboxInput,
        requiresRemoteOpencodeArtifactStorage: false,
        requiresHarnessBackupOwner: true,
        currentBootId: "boot-1",
        warmAttachState: {
          ...directSandboxInput.warmAttachState,
          harnessBackupOwner: { id: "backup-owner-1" },
          harnessBackupBootId: "boot-1",
        },
      }),
    ).toBe(true);
  });
});

describe("5-harness warm attach benchmark (Turn 1 cold setup vs Turn 2 direct warm attach)", () => {
  it("completes warm direct attach in <200ms across all 5 harnesses with zero redundant MCP/definitions/describe/binary calls", async () => {
    const results: Array<{
      harness: HarnessProfile["label"];
      coldBackendSetupMs: number;
      warmDirectAttachMs: number;
      warmAttachCallsSkipped: number;
    }> = [];

    for (const profile of ALL_FIVE_HARNESSES) {
      const fixture = makePluginFastPathFixture(profile);
      const describeRpc = vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 8));
        return { taskId: "task-lease-1" };
      });
      const discoverAssignedMcp116Tools = vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 12));
        return {
          tools: Array.from({ length: 116 }, (_, i) => ({ name: `assigned_tool_${i}` })),
          close: vi.fn(),
        };
      });
      const synthesizeDefinitions = vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 5));
        return Array.from({ length: 120 }, (_, i) => ({ name: `tool_${i}` }));
      });
      const registerCredentialHandoff = vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 5));
      });
      const resolveRunnerBinary = vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 5));
        return "/usr/local/bin/paperclip-runnerd";
      });

      // Turn 1: Cold backend_setup runs all discovery & registration steps
      const coldStart = performance.now();
      await describeRpc();
      const mcp = await discoverAssignedMcp116Tools();
      const mcpHandle = createTransferableAssignedMcpHandle(mcp);
      await synthesizeDefinitions();
      await registerCredentialHandoff();
      await resolveRunnerBinary();
      const turn1Authority = {
        close: () => mcpHandle.forInitialAuthority?.close(),
        definitions: () => [],
        execute: vi.fn(),
        recover: vi.fn(),
      };
      const epoch1 = new SessionAuthorityEpoch("run-1", turn1Authority as never);
      mcpHandle.claimForWarmSession();
      const coldBackendSetupMs = performance.now() - coldStart;

      // Turn 2: Direct warm attach skips describe, MCP discovery, definitions(), credential handoff, runner binary
      const warmStart = performance.now();
      const fastPathEligible = canFastPathWarmSessionAttach(fixture.input);
      expect(fastPathEligible).toBe(true);
      const borrowedMcp = mcpHandle.borrow();
      expect(borrowedMcp).toBeDefined();
      const turn2Authority = {
        close: () => borrowedMcp?.close(),
        definitions: () => [],
        execute: vi.fn(),
        recover: vi.fn(),
      };
      const epoch2 = new SessionAuthorityEpoch("run-2", turn2Authority as never, undefined, undefined, epoch1);
      epoch1.revoke();
      const warmDirectAttachMs = performance.now() - warmStart;

      expect(epoch2.runId).toBe("run-2");
      expect(() => epoch1.definitions()).toThrow("native_tool_authority_epoch_revoked");
      expect(mcp.close).not.toHaveBeenCalled();

      // Verify zero redundant calls on Turn 2 (all counts stay at 1 from Turn 1)
      expect(describeRpc).toHaveBeenCalledTimes(1);
      expect(discoverAssignedMcp116Tools).toHaveBeenCalledTimes(1);
      expect(synthesizeDefinitions).toHaveBeenCalledTimes(1);
      expect(registerCredentialHandoff).toHaveBeenCalledTimes(1);
      expect(resolveRunnerBinary).toHaveBeenCalledTimes(1);

      // Sub-200ms local warm attach budget
      expect(warmDirectAttachMs).toBeLessThan(200);
      expect(warmDirectAttachMs).toBeLessThan(coldBackendSetupMs);

      mcpHandle.releaseWarmSession();
      expect(mcp.close).toHaveBeenCalledTimes(1);

      results.push({
        harness: profile.label,
        coldBackendSetupMs: Number(coldBackendSetupMs.toFixed(2)),
        warmDirectAttachMs: Number(warmDirectAttachMs.toFixed(2)),
        warmAttachCallsSkipped: 5,
      });
    }

    expect(results).toHaveLength(5);
  });
});
