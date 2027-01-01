import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { environmentLeases, heartbeatRuns, issues, nativeRunFinalizations, type Db } from "@paperclipai/db";
import type { NativeExecutionInput, PrpEvent } from "../../vendor/paperclip-runner/index.js";
import * as runtimeApi from "../../runtime-api.js";
import { ToolGatewayHttpError } from "../tool-gateway.js";
import * as antigravityConnectionPolicy from "./antigravity-connection-policy.js";
import * as antigravityRelease from "./antigravity-release.js";
import { antigravityExecution } from "./antigravity.test-fixture.js";
import * as assignedMcpModule from "./assigned-mcp-tools.js";
import * as controllerRecovery from "./native-controller-recovery.js";
import * as heartbeatRunEvents from "../heartbeat-run-events.js";
import * as pluginTaskCredentialWriteback from "../plugin-task-credential-writeback.js";
import * as pluginCredentialsModule from "./plugin-runner-credentials.js";
import * as pluginTaskRuntime from "./plugin-runner-task.js";
import {
  canFastPathWarmSessionAttach,
  computeWarmAssignedMcpKey,
  computeWarmPluginCredentialKey,
  createTransferableAssignedMcpHandle,
  executePaperclipNativeSession,
  hasIdleWarmPluginTaskSession,
  prefetchPluginTaskDescriptionForRun,
  explainFastPathWarmSessionAttach,
  scopedRunnerdStateRoot,
} from "./native-session-executor.js";

const mockRunnerState = vi.hoisted(() => ({
  execute: vi.fn(),
}));

vi.mock("../../vendor/paperclip-runner/index.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../vendor/paperclip-runner/index.js")>();
  return {
    ...actual,
    executeNativeSession: (...args: unknown[]) => mockRunnerState.execute(...args),
  };
});

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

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

  it("fails closed on explicit refreshTools or assignment mismatch, while admitting harnesses with toolRefreshOnResume capability", () => {
    const fixture = makePluginFastPathFixture(ALL_FIVE_HARNESSES[0]);
    expect(canFastPathWarmSessionAttach({ ...fixture.input, refreshTools: true })).toBe(false);
    expect(explainFastPathWarmSessionAttach({ ...fixture.input, refreshTools: true })).toBe("refresh_tools");
    // `toolRefreshOnResume` is a harness capability flag (true for Codex/Claude), not a per-run refresh request.
    expect(canFastPathWarmSessionAttach({ ...fixture.input, toolRefreshOnResume: true })).toBe(true);
    expect(explainFastPathWarmSessionAttach({ ...fixture.input, toolRefreshOnResume: true })).toBeNull();
    // Any actual MCP/assignment change still fails closed on assigned_mcp_key_mismatch.
    expect(
      explainFastPathWarmSessionAttach({
        ...fixture.input,
        toolRefreshOnResume: true,
        currentAssignedMcpKey: "different-assignment-key",
      }),
    ).toBe("assigned_mcp_key_mismatch");
  });

  it("allows per-run MCP token rotation via rebind while failing closed when gateway URL, workMode, pinnedMcpDigest, or skills change", () => {
    const profile = ALL_FIVE_HARNESSES[2]; // claude
    const fixture = makePluginFastPathFixture(profile);

    // Every heartbeat_run mints a fresh PAPERCLIP_NATIVE_MCP_TOKEN. Token
    // rotation must keep the catalog key stable so tryFastPathWarmAttach can
    // validate and rebind the new run's token without re-discovering 100+ tools.
    const rotatedTokenKey = computeWarmAssignedMcpKey({
      companyId: "company-1",
      workMode: "standard",
      providerKind: profile.providerKind,
      providerAgent: profile.providerAgent,
      pinnedMcpDigest: "sha256:mcp-v1",
      pinnedSkillKeys: ["paperclip", "github"],
      runnerEnvironment: { ...fixture.runnerEnvironment, PAPERCLIP_NATIVE_MCP_TOKEN: "tok_v2" },
    });
    expect(rotatedTokenKey).toBe(fixture.assignedMcpKey);
    expect(canFastPathWarmSessionAttach({ ...fixture.input, currentAssignedMcpKey: rotatedTokenKey })).toBe(true);

    const changedGatewayUrlKey = computeWarmAssignedMcpKey({
      companyId: "company-1",
      workMode: "standard",
      providerKind: profile.providerKind,
      providerAgent: profile.providerAgent,
      pinnedMcpDigest: "sha256:mcp-v1",
      pinnedSkillKeys: ["paperclip", "github"],
      runnerEnvironment: { ...fixture.runnerEnvironment, PAPERCLIP_NATIVE_MCP_URL: "http://127.0.0.1:3100/mcp/gateways/gw_other" },
    });
    expect(changedGatewayUrlKey).not.toBe(fixture.assignedMcpKey);
    expect(canFastPathWarmSessionAttach({ ...fixture.input, currentAssignedMcpKey: changedGatewayUrlKey })).toBe(false);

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

  it("fails closed when plugin credential identity, account identity, leaseId, configured env, or openRouterProxy change", () => {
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

  it("admits Antigravity plugin-task warm fast path when per-turn temp credential home and leaseId rotate on the same physical taskId, and fails closed otherwise", () => {
    const profile = ALL_FIVE_HARNESSES[0]; // antigravity
    const fixture = makePluginFastPathFixture(profile);

    const turn2RotatedTempHomeAndLeaseKey = computeWarmPluginCredentialKey({
      providerKind: profile.providerKind,
      providerAgent: profile.providerAgent,
      taskId: "task-lease-1",
      leaseId: "lease-2",
      managedAiCredentialIdentity: "grant-v1",
      managedAiAccountIdentity: "acct-v1",
      managedAiCredentialHome: "/tmp/cred-home-turn-2",
      hasWriteback: true,
      hasGoogleWriteback: true,
      projectIds: ["proj-1"],
      configuredEnvironment: { FOO: "bar" },
      geminiApiKeyPresent: false,
      lifecycleMode: "warm",
    });
    expect(turn2RotatedTempHomeAndLeaseKey).toBe(fixture.pluginCredentialKey);
    expect(explainFastPathWarmSessionAttach({
      ...fixture.input,
      currentPluginCredentialKey: turn2RotatedTempHomeAndLeaseKey,
    })).toBeNull();

    // Missing leaseId on a writeback run must still fail closed.
    const missingLeaseKey = computeWarmPluginCredentialKey({
      providerKind: profile.providerKind,
      providerAgent: profile.providerAgent,
      taskId: "task-lease-1",
      leaseId: null,
      managedAiCredentialIdentity: "grant-v1",
      managedAiAccountIdentity: "acct-v1",
      managedAiCredentialHome: "/tmp/cred-home-turn-2",
      hasWriteback: true,
      hasGoogleWriteback: true,
      projectIds: ["proj-1"],
      configuredEnvironment: { FOO: "bar" },
      geminiApiKeyPresent: false,
      lifecycleMode: "warm",
    });
    expect(missingLeaseKey).not.toBe(fixture.pluginCredentialKey);
    expect(explainFastPathWarmSessionAttach({
      ...fixture.input,
      currentPluginCredentialKey: missingLeaseKey,
    })).toBe("plugin_credential_key_mismatch");

    // Without writeback, a changed credential home must still fail closed.
    const noWritebackHome1 = computeWarmPluginCredentialKey({
      providerKind: profile.providerKind,
      providerAgent: profile.providerAgent,
      taskId: "task-lease-1",
      leaseId: "lease-1",
      managedAiCredentialIdentity: "grant-v1",
      managedAiAccountIdentity: "acct-v1",
      managedAiCredentialHome: "/tmp/cred-home-1",
      hasWriteback: false,
      hasGoogleWriteback: false,
      projectIds: ["proj-1"],
      configuredEnvironment: { FOO: "bar" },
      geminiApiKeyPresent: false,
      lifecycleMode: "warm",
    });
    const noWritebackHome2 = computeWarmPluginCredentialKey({
      providerKind: profile.providerKind,
      providerAgent: profile.providerAgent,
      taskId: "task-lease-1",
      leaseId: "lease-1",
      managedAiCredentialIdentity: "grant-v1",
      managedAiAccountIdentity: "acct-v1",
      managedAiCredentialHome: "/tmp/cred-home-2",
      hasWriteback: false,
      hasGoogleWriteback: false,
      projectIds: ["proj-1"],
      configuredEnvironment: { FOO: "bar" },
      geminiApiKeyPresent: false,
      lifecycleMode: "warm",
    });
    expect(noWritebackHome2).not.toBe(noWritebackHome1);

    // Without writeback/account identity, a rotated account identity must still fail closed.
    const rotatedAccountKey = computeWarmPluginCredentialKey({
      providerKind: profile.providerKind,
      providerAgent: profile.providerAgent,
      taskId: "task-lease-1",
      leaseId: "lease-2",
      managedAiCredentialIdentity: "grant-v1",
      managedAiAccountIdentity: "acct-v2",
      managedAiCredentialHome: "/tmp/cred-home-turn-2",
      hasWriteback: true,
      hasGoogleWriteback: true,
      projectIds: ["proj-1"],
      configuredEnvironment: { FOO: "bar" },
      geminiApiKeyPresent: false,
      lifecycleMode: "warm",
    });
    expect(rotatedAccountKey).not.toBe(fixture.pluginCredentialKey);
    expect(explainFastPathWarmSessionAttach({
      ...fixture.input,
      currentPluginCredentialKey: rotatedAccountKey,
    })).toBe("plugin_credential_key_mismatch");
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
    expect(
      explainFastPathWarmSessionAttach({
        ...fixture.input,
        currentCodeModeEnabled: true,
        warmAttachState: { ...fixture.input.warmAttachState, codeModeEnabled: false },
      }),
    ).toBe("code_mode_mismatch");
    expect(
      explainFastPathWarmSessionAttach({
        ...fixture.input,
        currentCodeModeEnabled: false,
        warmAttachState: { ...fixture.input.warmAttachState, codeModeEnabled: true },
      }),
    ).toBe("code_mode_mismatch");
    expect(
      explainFastPathWarmSessionAttach({
        ...fixture.input,
        currentInteractiveDecisionViewsEnabled: true,
        warmAttachState: { ...fixture.input.warmAttachState, interactiveDecisionViewsEnabled: false },
      }),
    ).toBe("decision_views_mismatch");
    expect(
      explainFastPathWarmSessionAttach({
        ...fixture.input,
        currentInteractiveDecisionViewsEnabled: false,
        warmAttachState: { ...fixture.input.warmAttachState, interactiveDecisionViewsEnabled: true },
      }),
    ).toBe("decision_views_mismatch");
    fixture.release();
    expect(canFastPathWarmSessionAttach(fixture.input)).toBe(false);
  });

  it("admits non-plugin warm sessions when managed AI credential identity matches and fails closed on mismatch", () => {
    const fixture = makePluginFastPathFixture(ALL_FIVE_HARNESSES[1]); // codex
    const nonPluginBase = {
      ...fixture.input,
      currentUsesPluginTask: false,
      currentPluginTaskId: undefined,
      currentRetainedPluginTaskOwner: undefined,
      currentPluginCredentialKey: undefined,
      currentTargetKind: "local" as const,
      managedAiCredentialHome: "/tmp/codex-home",
      managedAiAccountIdentity: "acct-1",
      managedAiCredentialIdentity: "cred-gen-1",
      hasManagedAiCredentialWriteback: true,
      warmAttachState: {
        ...fixture.input.warmAttachState,
        usesPluginTask: false,
        targetKind: "local" as const,
        managedAiCredentialHome: "/tmp/codex-home",
        managedAiAccountIdentity: "acct-1",
        managedAiCredentialIdentity: "cred-gen-1",
        hasManagedAiCredentialWriteback: true,
        hasAntigravityOrGrokOrCursorCloud: false,
      },
    };
    expect(canFastPathWarmSessionAttach(nonPluginBase)).toBe(true);
    // Disposable per-run temp home paths may rotate across managed turns when writeback + stable identities match.
    expect(canFastPathWarmSessionAttach({ ...nonPluginBase, managedAiCredentialHome: "/tmp/codex-home-turn-2" })).toBe(true);
    // Without writeback, a changed credential home still fails closed.
    expect(
      explainFastPathWarmSessionAttach({
        ...nonPluginBase,
        hasManagedAiCredentialWriteback: false,
        managedAiCredentialHome: "/tmp/codex-home-2",
        warmAttachState: { ...nonPluginBase.warmAttachState, hasManagedAiCredentialWriteback: false },
      }),
    ).toBe("managed_ai_credential_mismatch");
    expect(explainFastPathWarmSessionAttach({ ...nonPluginBase, managedAiAccountIdentity: "acct-2" })).toBe("managed_ai_credential_mismatch");
    expect(explainFastPathWarmSessionAttach({ ...nonPluginBase, managedAiCredentialIdentity: "cred-gen-2" })).toBe("managed_ai_credential_mismatch");
    expect(explainFastPathWarmSessionAttach({ ...nonPluginBase, hasManagedAiCredentialWriteback: false })).toBe("managed_ai_credential_mismatch");
  });

  it("admits non-plugin-task remote sandboxes with managed AI credentials when guards match and fails closed otherwise", () => {
    const fixture = makePluginFastPathFixture(ALL_FIVE_HARNESSES[0]); // codex
    const directSandboxInput = {
      ...fixture.input,
      currentUsesPluginTask: false,
      currentPluginTaskId: undefined,
      currentRetainedPluginTaskOwner: undefined,
      currentPluginCredentialKey: undefined,
      currentRemoteCwd: "/workspace",
      currentRemoteTransport: "sandbox" as const,
      currentRemoteEnvironmentId: "env-sandbox-1",
      currentRemoteProviderKey: "paperclip-sandbox",
      currentRemoteLeaseId: "lease-sandbox-1",
      currentRemoteProviderLeaseId: "provider-sandbox-1",
      requiresRemoteOpencodeArtifactStorage: false,
      managedAiAccountIdentity: "acct-codie-1",
      managedAiCredentialIdentity: "cred-codie-gen-1",
      hasManagedAiCredentialWriteback: true,
      warmAttachState: {
        ...fixture.input.warmAttachState,
        usesPluginTask: false,
        remoteCwd: "/workspace",
        remoteTransport: "sandbox" as const,
        remoteEnvironmentId: "env-sandbox-1",
        remoteProviderKey: "paperclip-sandbox",
        remoteLeaseId: "lease-sandbox-1",
        remoteProviderLeaseId: "provider-sandbox-1",
        hasRemoteCheckpoint: true,
        hasRemoteCredentialTarget: true,
        hasAntigravityOrGrokOrCursorCloud: false,
        managedAiAccountIdentity: "acct-codie-1",
        managedAiCredentialIdentity: "cred-codie-gen-1",
        hasManagedAiCredentialWriteback: true,
      },
    };
    expect(canFastPathWarmSessionAttach(directSandboxInput)).toBe(true);
    expect(explainFastPathWarmSessionAttach(directSandboxInput)).toBeNull();
    expect(canFastPathWarmSessionAttach({ ...directSandboxInput, currentRemoteLeaseId: "lease-sandbox-2" })).toBe(true);
    expect(explainFastPathWarmSessionAttach({ ...directSandboxInput, currentRemoteLeaseId: "lease-sandbox-2" })).toBeNull();
    expect(explainFastPathWarmSessionAttach({ ...directSandboxInput, warmAttachState: { ...directSandboxInput.warmAttachState, hasRemoteCheckpoint: false } })).toBe("remote_checkpoint_missing");
    expect(explainFastPathWarmSessionAttach({ ...directSandboxInput, warmAttachState: { ...directSandboxInput.warmAttachState, hasRemoteCredentialTarget: false } })).toBe("remote_credential_target_missing");
    expect(explainFastPathWarmSessionAttach({ ...directSandboxInput, requiresRemoteOpencodeArtifactStorage: true })).toBe("remote_opencode_artifact_storage");
    expect(explainFastPathWarmSessionAttach({ ...directSandboxInput, warmAttachState: { ...directSandboxInput.warmAttachState, hasAntigravityOrGrokOrCursorCloud: true } })).toBe("remote_antigravity_grok_or_cursor_cloud");
    expect(explainFastPathWarmSessionAttach({ ...directSandboxInput, currentRemoteCwd: "/other-workspace" })).toBe("remote_cwd_mismatch");
    expect(explainFastPathWarmSessionAttach({ ...directSandboxInput, currentRemoteTransport: "ssh" })).toBe("remote_transport_mismatch");
    expect(explainFastPathWarmSessionAttach({ ...directSandboxInput, currentRemoteEnvironmentId: "env-sandbox-2" })).toBe("remote_environment_mismatch");
    expect(explainFastPathWarmSessionAttach({ ...directSandboxInput, currentRemoteProviderKey: "other-sandbox" })).toBe("remote_provider_key_mismatch");
    expect(explainFastPathWarmSessionAttach({ ...directSandboxInput, currentRemoteProviderLeaseId: "provider-sandbox-2" })).toBe("remote_provider_lease_mismatch");
    expect(explainFastPathWarmSessionAttach({ ...directSandboxInput, currentRemoteProviderLeaseId: undefined })).toBe("remote_provider_lease_mismatch");
    expect(explainFastPathWarmSessionAttach({ ...directSandboxInput, warmAttachState: { ...directSandboxInput.warmAttachState, remoteProviderLeaseId: undefined } })).toBe("remote_provider_lease_mismatch");
    expect(explainFastPathWarmSessionAttach({ ...directSandboxInput, currentRemoteLeaseId: undefined })).toBe("remote_lease_mismatch");
    expect(
      explainFastPathWarmSessionAttach({
        ...directSandboxInput,
        currentRemoteLeaseId: undefined,
        warmAttachState: { ...directSandboxInput.warmAttachState, remoteLeaseId: undefined },
      }),
    ).toBe("remote_lease_mismatch");
    expect(
      explainFastPathWarmSessionAttach({
        ...directSandboxInput,
        currentRemoteLeaseId: "lease-sandbox-2",
        currentRemoteProviderLeaseId: undefined,
        warmAttachState: { ...directSandboxInput.warmAttachState, remoteProviderLeaseId: undefined },
      }),
    ).toBe("remote_lease_mismatch");
    expect(canFastPathWarmSessionAttach({ ...directSandboxInput, currentTargetKind: "local", warmAttachState: { ...directSandboxInput.warmAttachState, targetKind: "local", hasRemoteCheckpoint: false, hasRemoteCredentialTarget: false } })).toBe(true);
  });
});

describe("executePaperclipNativeSession direct warm attach consumer", () => {
  function createLeaseDb(execution: NativeExecutionInput, previous?: NativeExecutionInput, leaseId = "lease-direct-1") {
    const coordinator = {
      runId: execution.binding.runId,
      companyId: execution.binding.companyId,
      issueId: execution.binding.issueId,
      attempt: 0,
      phase: "observed",
      leaseOwner: null,
      leaseExpiresAt: null,
      resultId: null,
      controllerBootId: null,
      controllerGeneration: 0,
      failureDetail: null,
    };
    const makeChain = (rows: unknown[]) => {
      const chain: Record<string, unknown> = {
        where: () => chain,
        innerJoin: () => chain,
        leftJoin: () => chain,
        orderBy: () => chain,
        for: () => chain,
        limit: () => chain,
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(rows).then(resolve, reject),
      };
      return chain;
    };
    const db = {
      execute: async () => [],
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
      select: (fields?: Record<string, unknown>) => ({
        from: (table: unknown) => {
          if (table === nativeRunFinalizations) return makeChain([coordinator]);
          if (table === heartbeatRuns) {
            if (previous && fields?.status === heartbeatRuns.status && fields?.runnerProfileJson === heartbeatRuns.runnerProfileJson && !fields?.nativeIssueId) {
              return makeChain([{
                status: "succeeded",
                runnerProfileJson: { nativeExecutionInput: previous },
              }]);
            }
            if (fields?.runId === heartbeatRuns.id || fields?.run === heartbeatRuns) {
              return makeChain([]);
            }
            return makeChain([{
              id: execution.binding.runId,
              runId: execution.binding.runId,
              companyId: execution.binding.companyId,
              agentId: execution.binding.agentId,
              nativeIssueId: execution.binding.issueId,
              nativeSessionId: execution.session.normalizedSessionId,
              runnerInstanceId: `runner-${execution.binding.issueId.replace(/^issue-/, "")}`,
              completionContractId: execution.completionContract.id,
              completionContractSha256: execution.completionContract.sha256,
              agentStatus: "active",
              assigneeAgentId: execution.binding.agentId,
              issueAssigneeAgentId: execution.binding.agentId,
              issueExecutionRunId: execution.binding.runId,
              runtimeMode: "native",
              status: "running",
              resultJson: {},
              runnerProfileJson: {},
              contextSnapshot: null,
            }]);
          }
          if (table === environmentLeases) {
            return makeChain([{
              id: leaseId,
              companyId: execution.binding.companyId,
              provider: "unikraft-tasks",
              providerLeaseId: "task-direct-1",
              metadata: { runnerTaskSessionRetained: true },
            }]);
          }
          if (table === issues) {
            return makeChain([{ id: execution.binding.issueId, companyId: execution.binding.companyId, conversationAgentId: null }]);
          }
          return makeChain([]);
        },
      }),
      insert: () => ({
        values: () => ({
          onConflictDoNothing: () => ({ returning: async () => [] }),
          onConflictDoUpdate: () => ({ returning: async () => [] }),
          returning: async () => [],
        }),
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: () => ({
            returning: async () => {
              if (table === nativeRunFinalizations) {
                Object.assign(coordinator, values);
                return [coordinator];
              }
              return [{ id: execution.binding.runId }];
            },
          }),
        }),
      }),
    };
    return db as unknown as Db;
  }

  function createWarmExecution(cwd: string, suffix: string, runId: string): NativeExecutionInput {
    const base = antigravityExecution({
      runId,
      issueId: `issue-${suffix}`,
      workspaceId: `workspace-${suffix}`,
      sessionId: `session-${suffix}`,
    });
    const instructionsRoot = join(cwd, "instructions");
    if (!("runtimeContext" in base)) {
      throw new Error("Expected antigravityExecution fixture to include runtimeContext");
    }
    return {
      ...base,
      workspace: { ...base.workspace, cwd },
      runtimeContext: {
        ...base.runtimeContext,
        instructions: {
          ...base.runtimeContext.instructions,
          bundle: {
            ...base.runtimeContext.instructions.bundle,
            rootPath: instructionsRoot,
          },
        },
      },
      session: {
        ...base.session,
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
      },
    } as NativeExecutionInput;
  }

  it("skips MCP discovery and credential prep on Turn 2 warm attach, rebinds per-run authority and GitHub broker, and falls back on refreshTools", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-direct-attach-"));
    tempDirs.push(root);
    await mkdir(join(root, "state"), { recursive: true });
    await mkdir(join(root, "instructions"), { recursive: true });
    await writeFile(join(root, "instructions", "AGENTS.md"), "# instructions\n", "utf8");
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(root, "state"));
    vi.spyOn(antigravityRelease, "antigravityReleasePending").mockReturnValue(false);
    vi.spyOn(antigravityConnectionPolicy, "antigravityConnectionRefusal").mockReturnValue(null);
    vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({ kind: "no_prior_execution" });
    vi.spyOn(runtimeApi, "resolveLocalRuntimeApiUrl").mockReturnValue("http://127.0.0.1:3100");

    const mcpCloseCalls: ReturnType<typeof vi.fn>[] = [];
    vi.spyOn(assignedMcpModule, "getAssignedMcpGateway").mockReturnValue({} as never);
    const createMcpSpy = vi.spyOn(assignedMcpModule, "createAssignedMcpTools").mockImplementation(async () => {
      const close = vi.fn();
      mcpCloseCalls.push(close);
      return {
        definitions: () => [],
        has: () => false,
        execute: async () => ({}),
        close,
      } as unknown as Awaited<ReturnType<typeof assignedMcpModule.createAssignedMcpTools>>;
    });
    const prepareCredsSpy = vi.spyOn(pluginCredentialsModule, "preparePluginRunnerCredentials");

    const suffix = "direct-attach-consumer";
    const first = createWarmExecution(root, suffix, `run-${suffix}-1`);
    const second = createWarmExecution(root, suffix, `run-${suffix}-2`);
    const third = createWarmExecution(root, suffix, `run-${suffix}-3`);
    const warmSession = { close: vi.fn(async () => undefined) };
    const createOwner = pluginTaskRuntime.createPluginRunnerTaskOwner;
    const rebind = vi.fn();
    vi.spyOn(pluginTaskRuntime, "createPluginRunnerTaskOwner").mockImplementation(ownerInput => ({
      ...createOwner(ownerInput),
      rebind,
    }));

    const observedExistingSessions: unknown[] = [];
    const observedConstraints: unknown[] = [];
    mockRunnerState.execute.mockReset().mockImplementation(async (options: {
      input: NativeExecutionInput;
      existingSession?: unknown;
      backend: { preparedTaskConstraints?: readonly string[] };
      onSession?: (session: unknown) => Promise<void>;
    }) => {
      observedExistingSessions.push(options.existingSession);
      observedConstraints.push(options.backend.preparedTaskConstraints);
      const stateRoot = scopedRunnerdStateRoot(options.input);
      await mkdir(join(stateRoot, "control-plane"), { recursive: true });
      const identity = {
        companyId: options.input.binding.companyId,
        agentId: options.input.binding.agentId,
        issueId: options.input.binding.issueId,
        runId: options.input.binding.runId,
        sessionId: options.input.session.normalizedSessionId,
        normalizedSessionId: options.input.session.normalizedSessionId,
        executionWorkspaceId: options.input.binding.executionWorkspaceId,
        runnerInstanceId: `runner-${suffix}`,
        environmentLeaseId: "lease-direct-1",
      };
      await writeFile(
        join(stateRoot, "control-plane", "control-plane-state.json"),
        JSON.stringify({
          schema: "paperclip.runner.durable.control-plane-state.v1",
          identity,
          commands: [{ status: "completed" }],
          committedEvents: [{ eventType: "run.terminal", envelope: identity }],
        }),
        "utf8",
      );
      await options.onSession?.(warmSession);
      return {
        result: { summary: "done" },
        terminal: { runTerminalState: "succeeded" },
        turnId: `turn-${options.input.binding.runId}`,
        normalizedSessionId: options.input.session.normalizedSessionId,
        providerSessionId: "provider-session-1",
        driverKind: "acpx_runtime",
        driverVersion: "1",
        nativeEventCount: 1,
        highestContiguousSourceSeq: 1,
        usage: null,
      };
    });

    const runnerTask = vi.fn(async (op: { kind: string }) => {
      if (op.kind === "describe") {
        return {
          kind: "description",
          taskId: "task-direct-1",
          warmTaskVersion: 1,
          launchPreparationVersion: 1,
          projectAuthCheckVersion: 1,
          releaseResumeVersion: 1,
          executionContextVersion: 1,
          githubCredentialBrokerVersion: 1,
          runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
        };
      }
      return { kind: "accepted", taskId: "task-direct-1" };
    });

    const makeTarget = (outcome: "created" | "resumed") => ({
      kind: "remote" as const,
      transport: "sandbox" as const,
      environmentId: "env-unikraft",
      remoteCwd: "/workspace",
      leaseId: "lease-direct-1",
      sandboxLeaseAcquisition: { outcome, providerLeaseId: "task-direct-1" },
      runnerTask: runnerTask as never,
    });

    const baseEnv = {
      GEMINI_API_KEY: "fixture-gemini-key",
      PAPERCLIP_NATIVE_MCP_URL: "https://control.paperclip.test/mcp/gateways/gw_123",
      PAPERCLIP_NATIVE_MCP_NAME: "paperclip",
      PAPERCLIP_NATIVE_MCP_TOKEN: "tok_v1",
      PAPERCLIP_GITHUB_BROKER_URL: "https://control.paperclip.test/github",
    };

    const sharedOptions = {
      runnerInstanceId: `runner-${suffix}`,
      useRunnerd: true,
      runnerIngressAuthorized: true,
      managedGitHub: true,
      toolRefreshOnResume: true,
      managedAiAccountIdentity: "grant-google:user-1:secret-1:0",
      managedAiCredentialIdentity: "grant-google:user-1:gen-1",
    };

    // Turn 1 (cold): runs full createRunnerdBackend (MCP discovery + credential prep)
    await executePaperclipNativeSession({
      ...sharedOptions,
      runnerEnvironment: { ...baseEnv, PAPERCLIP_GITHUB_BROKER_TOKEN: "gh-tok-1" },
      runnerExecutionTarget: makeTarget("created") as never,
      db: createLeaseDb(first),
      execution: first,
    });
    expect(createMcpSpy).toHaveBeenCalledTimes(1);
    expect(prepareCredsSpy).toHaveBeenCalledTimes(1);
    expect(mcpCloseCalls[0]).not.toHaveBeenCalled();

    // Turn 2 (warm direct attach): skips MCP discovery & credential prep, rebinds fresh runId & GitHub broker
    prefetchPluginTaskDescriptionForRun(second.binding.runId, "task-direct-1", Promise.reject(new Error("describe unavailable")));
    const describesBeforeTurn2 = runnerTask.mock.calls.filter(([op]) => op.kind === "describe").length;
    const turn2Start = performance.now();
    await executePaperclipNativeSession({
      ...sharedOptions,
      runnerEnvironment: { ...baseEnv, PAPERCLIP_GITHUB_BROKER_TOKEN: "gh-tok-2" },
      runnerExecutionTarget: makeTarget("resumed") as never,
      db: createLeaseDb(second, first),
      execution: second,
    });
    const turn2Ms = performance.now() - turn2Start;
    expect(runnerTask.mock.calls.filter(([op]) => op.kind === "describe")).toHaveLength(describesBeforeTurn2 + 1);

    expect(observedExistingSessions[1]).toBe(warmSession);
    expect(createMcpSpy).toHaveBeenCalledTimes(1);
    expect(prepareCredsSpy).toHaveBeenCalledTimes(1);
    expect(rebind).toHaveBeenCalledTimes(1);
    expect(rebind.mock.calls[0]?.[0]).toMatchObject({
      authorityRunId: second.binding.runId,
      githubBroker: { url: "https://control.paperclip.test/github", token: "gh-tok-2" },
    });
    // Shared MCP catalog must NOT have been closed when Turn 1's authority epoch was revoked
    expect(mcpCloseCalls[0]).not.toHaveBeenCalled();
    expect(turn2Ms).toBeLessThan(200);
    expect(observedConstraints[0]).toEqual(expect.arrayContaining([expect.stringContaining("Obtain one accepted result")]));
    expect(observedConstraints[1]).toEqual(observedConstraints[0]);

    // Turn 3 (fail-closed fallback on refreshTools): runs full createRunnerdBackend again and releases old MCP handle
    await executePaperclipNativeSession({
      ...sharedOptions,
      refreshTools: true,
      runnerEnvironment: { ...baseEnv, PAPERCLIP_GITHUB_BROKER_TOKEN: "gh-tok-3" },
      runnerExecutionTarget: makeTarget("resumed") as never,
      db: createLeaseDb(third, second),
      execution: third,
    });
    expect(createMcpSpy).toHaveBeenCalledTimes(2);
    expect(prepareCredsSpy).toHaveBeenCalledTimes(2);
    expect(mcpCloseCalls[0]).toHaveBeenCalledTimes(1);
  });

  it("rebinds rotated PAPERCLIP_NATIVE_MCP_TOKEN on warm attach without re-discovery, falls back on digest mismatch, and propagates auth errors", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-direct-attach-rebind-"));
    tempDirs.push(root);
    await mkdir(join(root, "state"), { recursive: true });
    await mkdir(join(root, "instructions"), { recursive: true });
    await writeFile(join(root, "instructions", "AGENTS.md"), "# instructions\n", "utf8");
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(root, "state"));
    vi.spyOn(antigravityRelease, "antigravityReleasePending").mockReturnValue(false);
    vi.spyOn(antigravityConnectionPolicy, "antigravityConnectionRefusal").mockReturnValue(null);
    vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({ kind: "no_prior_execution" });
    vi.spyOn(runtimeApi, "resolveLocalRuntimeApiUrl").mockReturnValue("http://127.0.0.1:3100");

    const listToolsForNamedGateway = vi.fn(async () => [
      {
        name: "assigned_echo",
        description: "Echo input",
        inputSchema: { type: "object", properties: { msg: { type: "string" } } },
      },
    ]);
    const validateNamedGatewayToken = vi.fn(async (input: {
      gatewayPublicId?: string | null;
      bearerToken: string;
      expectedAssignmentDigest: string;
    }) => {
      if (input.bearerToken === "tok_bad") {
        throw new ToolGatewayHttpError(401, "Invalid MCP gateway token", "invalid_gateway_token");
      }
      if (input.bearerToken === "tok_v3") {
        return false;
      }
      return true;
    });
    const executeTool = vi.fn(async (input: {
      gatewayPublicId?: string | null;
      sessionToken?: string;
      toolName: string;
    }) => ({
      status: "completed" as const,
      result: {
        content: [{ type: "text", text: `ok:${input.sessionToken ?? ""}` }],
        isError: false,
      },
    }));

    vi.spyOn(assignedMcpModule, "getAssignedMcpGateway").mockReturnValue({
      listToolsForNamedGateway,
      validateNamedGatewayToken,
      executeTool,
    } as never);

    // Wrap the real createAssignedMcpTools to capture each rebound catalog returned to the authority
    const realCreateAssignedMcpTools = assignedMcpModule.createAssignedMcpTools;
    const reboundCatalogs: Array<Awaited<ReturnType<typeof assignedMcpModule.createAssignedMcpTools>>> = [];
    vi.spyOn(assignedMcpModule, "createAssignedMcpTools").mockImplementation(async (...args) => {
      const catalog = await realCreateAssignedMcpTools(...args);
      if (catalog.rebindForRun) {
        const origRebind = catalog.rebindForRun.bind(catalog);
        catalog.rebindForRun = async (next) => {
          const rebound = await origRebind(next);
          if (rebound) reboundCatalogs.push(rebound);
          return rebound;
        };
      }
      return catalog;
    });

    const suffix = "direct-attach-rebind";
    const turn1 = createWarmExecution(root, suffix, `run-${suffix}-1`);
    const turn2 = createWarmExecution(root, suffix, `run-${suffix}-2`);
    const turn3 = createWarmExecution(root, suffix, `run-${suffix}-3`);
    const turn4 = createWarmExecution(root, suffix, `run-${suffix}-4`);
    const warmSession = { close: vi.fn(async () => undefined) };
    const createOwner = pluginTaskRuntime.createPluginRunnerTaskOwner;
    vi.spyOn(pluginTaskRuntime, "createPluginRunnerTaskOwner").mockImplementation(ownerInput => ({
      ...createOwner(ownerInput),
      rebind: vi.fn(),
    }));

    mockRunnerState.execute.mockReset().mockImplementation(async (options: {
      input: NativeExecutionInput;
      existingSession?: unknown;
      onSession?: (session: unknown) => Promise<void>;
    }) => {
      const stateRoot = scopedRunnerdStateRoot(options.input);
      await mkdir(join(stateRoot, "control-plane"), { recursive: true });
      const identity = {
        companyId: options.input.binding.companyId,
        agentId: options.input.binding.agentId,
        issueId: options.input.binding.issueId,
        runId: options.input.binding.runId,
        sessionId: options.input.session.normalizedSessionId,
        normalizedSessionId: options.input.session.normalizedSessionId,
        executionWorkspaceId: options.input.binding.executionWorkspaceId,
        runnerInstanceId: `runner-${suffix}`,
        environmentLeaseId: "lease-direct-1",
      };
      await writeFile(
        join(stateRoot, "control-plane", "control-plane-state.json"),
        JSON.stringify({
          schema: "paperclip.runner.durable.control-plane-state.v1",
          identity,
          commands: [{ status: "completed" }],
          committedEvents: [{ eventType: "run.terminal", envelope: identity }],
        }),
        "utf8",
      );
      await options.onSession?.(warmSession);
      return {
        result: { summary: "done" },
        terminal: { runTerminalState: "succeeded" },
        turnId: `turn-${options.input.binding.runId}`,
        normalizedSessionId: options.input.session.normalizedSessionId,
        providerSessionId: "provider-session-1",
        driverKind: "acpx_runtime",
        driverVersion: "1",
        nativeEventCount: 1,
        highestContiguousSourceSeq: 1,
        usage: null,
      };
    });

    const runnerTask = vi.fn(async (op: { kind: string }) => {
      if (op.kind === "describe") {
        return {
          kind: "description",
          taskId: "task-direct-1",
          warmTaskVersion: 1,
          launchPreparationVersion: 1,
          projectAuthCheckVersion: 1,
          releaseResumeVersion: 1,
          executionContextVersion: 1,
          githubCredentialBrokerVersion: 1,
          runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
        };
      }
      return { kind: "accepted", taskId: "task-direct-1" };
    });

    const makeTarget = (outcome: "created" | "resumed") => ({
      kind: "remote" as const,
      transport: "sandbox" as const,
      environmentId: "env-unikraft",
      remoteCwd: "/workspace",
      leaseId: "lease-direct-1",
      sandboxLeaseAcquisition: { outcome, providerLeaseId: "task-direct-1" },
      runnerTask: runnerTask as never,
    });

    const baseEnv = {
      GEMINI_API_KEY: "fixture-gemini-key",
      PAPERCLIP_NATIVE_MCP_URL: "https://control.paperclip.test/mcp/gateways/gw_123",
      PAPERCLIP_NATIVE_MCP_NAME: "paperclip",
      PAPERCLIP_GITHUB_BROKER_URL: "https://control.paperclip.test/github",
    };

    const sharedOptions = {
      runnerInstanceId: `runner-${suffix}`,
      useRunnerd: true,
      runnerIngressAuthorized: true,
      managedGitHub: true,
      toolRefreshOnResume: true,
      managedAiAccountIdentity: "grant-google:user-1:secret-1:0",
      managedAiCredentialIdentity: "grant-google:user-1:gen-1",
    };

    // Turn 1 (cold): discovers tools once using tok_v1
    await executePaperclipNativeSession({
      ...sharedOptions,
      runnerEnvironment: { ...baseEnv, PAPERCLIP_NATIVE_MCP_TOKEN: "tok_v1", PAPERCLIP_GITHUB_BROKER_TOKEN: "gh-tok-1" },
      runnerExecutionTarget: makeTarget("created") as never,
      db: createLeaseDb(turn1),
      execution: turn1,
    });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(1);
    expect(validateNamedGatewayToken).toHaveBeenCalledTimes(0);

    // Turn 2 (warm attach with rotated tok_v2): validates & rebinds without re-discovering tools
    await executePaperclipNativeSession({
      ...sharedOptions,
      runnerEnvironment: { ...baseEnv, PAPERCLIP_NATIVE_MCP_TOKEN: "tok_v2", PAPERCLIP_GITHUB_BROKER_TOKEN: "gh-tok-2" },
      runnerExecutionTarget: makeTarget("resumed") as never,
      db: createLeaseDb(turn2, turn1),
      execution: turn2,
    });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(1);
    expect(validateNamedGatewayToken).toHaveBeenCalledTimes(1);
    expect(validateNamedGatewayToken).toHaveBeenLastCalledWith(
      expect.objectContaining({
        gatewayPublicId: "gw_123",
        bearerToken: "tok_v2",
        expectedAssignmentDigest: "runtimeContext" in turn2 ? turn2.runtimeContext.mcp.digest : undefined,
      }),
    );
    expect(reboundCatalogs).toHaveLength(1);
    const assignedDef = reboundCatalogs[0]!.definitions().find(
      def => typeof def.name === "string" && def.name.includes("assigned_echo"),
    );
    expect(assignedDef).toBeDefined();
    const toolResult = await reboundCatalogs[0]!.execute({ tool: String(assignedDef!.name), arguments: { msg: "hello" } });
    expect(executeTool).toHaveBeenCalledWith(
      expect.objectContaining({
        gatewayPublicId: "gw_123",
        sessionToken: "tok_v2",
        tool: "assigned_echo",
        parameters: { msg: "hello" },
      }),
    );
    expect(toolResult).toMatchObject({ content: [{ type: "text", text: "ok:tok_v2" }] });

    // Turn 3 (warm attach with tok_v3 where digest mismatches -> validateNamedGatewayToken returns false):
    // falls back to full discovery (listToolsForNamedGateway called a 2nd time with tok_v3)
    await executePaperclipNativeSession({
      ...sharedOptions,
      runnerEnvironment: { ...baseEnv, PAPERCLIP_NATIVE_MCP_TOKEN: "tok_v3", PAPERCLIP_GITHUB_BROKER_TOKEN: "gh-tok-3" },
      runnerExecutionTarget: makeTarget("resumed") as never,
      db: createLeaseDb(turn3, turn2),
      execution: turn3,
    });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(2);
    expect(listToolsForNamedGateway).toHaveBeenLastCalledWith(
      expect.objectContaining({
        gatewayPublicId: "gw_123",
        bearerToken: "tok_v3",
      }),
    );

    // Turn 4 (warm attach with invalid/revoked tok_bad -> validateNamedGatewayToken throws 401):
    // auth error propagates out instead of silently falling back
    await expect(
      executePaperclipNativeSession({
        ...sharedOptions,
        runnerEnvironment: { ...baseEnv, PAPERCLIP_NATIVE_MCP_TOKEN: "tok_bad", PAPERCLIP_GITHUB_BROKER_TOKEN: "gh-tok-4" },
        runnerExecutionTarget: makeTarget("resumed") as never,
        db: createLeaseDb(turn4, turn3),
        execution: turn4,
      }),
    ).rejects.toMatchObject({ status: 401 });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(2);
  });

  it("retires retained warm sessions when enableCodeMode toggles between turns so dynamic tools refresh immediately", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-direct-attach-codemode-"));
    tempDirs.push(root);
    await mkdir(join(root, "state"), { recursive: true });
    await mkdir(join(root, "instructions"), { recursive: true });
    await writeFile(join(root, "instructions", "AGENTS.md"), "# instructions\n", "utf8");
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(root, "state"));
    vi.spyOn(antigravityRelease, "antigravityReleasePending").mockReturnValue(false);
    vi.spyOn(antigravityConnectionPolicy, "antigravityConnectionRefusal").mockReturnValue(null);
    vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({ kind: "no_prior_execution" });
    vi.spyOn(runtimeApi, "resolveLocalRuntimeApiUrl").mockReturnValue("http://127.0.0.1:3100");
    vi.spyOn(assignedMcpModule, "getAssignedMcpGateway").mockReturnValue({} as never);
    const createMcpSpy = vi.spyOn(assignedMcpModule, "createAssignedMcpTools").mockResolvedValue({
      definitions: () => [],
      has: () => false,
      execute: async () => ({}),
      close: vi.fn(),
    } as unknown as Awaited<ReturnType<typeof assignedMcpModule.createAssignedMcpTools>>);

    const suffix = "code-mode-warm-toggle";
    const turn1 = createWarmExecution(root, suffix, `run-${suffix}-1`);
    const turn2 = createWarmExecution(root, suffix, `run-${suffix}-2`);
    const turn3 = createWarmExecution(root, suffix, `run-${suffix}-3`);
    const turn4 = createWarmExecution(root, suffix, `run-${suffix}-4`);
    const closeWarm = vi.fn(async () => undefined);
    const warmSession = { close: closeWarm };
    const createOwner = pluginTaskRuntime.createPluginRunnerTaskOwner;
    vi.spyOn(pluginTaskRuntime, "createPluginRunnerTaskOwner").mockImplementation((ownerInput) => ({
      ...createOwner(ownerInput),
      rebind: vi.fn(),
    }));

    const observedExistingSessions: unknown[] = [];
    mockRunnerState.execute.mockReset().mockImplementation(async (options: {
      input: NativeExecutionInput;
      existingSession?: unknown;
      onSession?: (session: unknown) => Promise<void>;
    }) => {
      observedExistingSessions.push(options.existingSession);
      const stateRoot = scopedRunnerdStateRoot(options.input);
      await mkdir(join(stateRoot, "control-plane"), { recursive: true });
      const identity = {
        companyId: options.input.binding.companyId,
        agentId: options.input.binding.agentId,
        issueId: options.input.binding.issueId,
        runId: options.input.binding.runId,
        sessionId: options.input.session.normalizedSessionId,
        normalizedSessionId: options.input.session.normalizedSessionId,
        executionWorkspaceId: options.input.binding.executionWorkspaceId,
        runnerInstanceId: `runner-${suffix}`,
        environmentLeaseId: "lease-direct-1",
      };
      await writeFile(
        join(stateRoot, "control-plane", "control-plane-state.json"),
        JSON.stringify({
          schema: "paperclip.runner.durable.control-plane-state.v1",
          identity,
          commands: [{ status: "completed" }],
          committedEvents: [{ eventType: "run.terminal", envelope: identity }],
        }),
        "utf8",
      );
      await options.onSession?.(warmSession);
      return {
        result: { summary: "done" },
        terminal: { runTerminalState: "succeeded" },
        turnId: `turn-${options.input.binding.runId}`,
        normalizedSessionId: options.input.session.normalizedSessionId,
        providerSessionId: "provider-session-1",
        driverKind: "acpx_runtime",
        driverVersion: "1",
        nativeEventCount: 1,
        highestContiguousSourceSeq: 1,
        usage: null,
      };
    });

    const runnerTask = vi.fn(async (op: { kind: string }) =>
      op.kind === "describe"
        ? {
            kind: "description",
            taskId: "task-direct-1",
            warmTaskVersion: 1,
            launchPreparationVersion: 1,
            projectAuthCheckVersion: 1,
            releaseResumeVersion: 1,
            executionContextVersion: 1,
            githubCredentialBrokerVersion: 1,
            runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
          }
        : { kind: "accepted", taskId: "task-direct-1" },
    );
    const makeTarget = (outcome: "created" | "resumed") => ({
      kind: "remote" as const,
      transport: "sandbox" as const,
      environmentId: "env-unikraft",
      remoteCwd: "/workspace",
      leaseId: "lease-direct-1",
      sandboxLeaseAcquisition: { outcome, providerLeaseId: "task-direct-1" },
      runnerTask: runnerTask as never,
    });
    const baseEnv = {
      GEMINI_API_KEY: "fixture-gemini-key",
      PAPERCLIP_NATIVE_MCP_URL: "https://control.paperclip.test/mcp/gateways/gw_123",
      PAPERCLIP_NATIVE_MCP_NAME: "paperclip",
      PAPERCLIP_NATIVE_MCP_TOKEN: "tok_v1",
      PAPERCLIP_GITHUB_BROKER_URL: "https://control.paperclip.test/github",
    };
    const sharedOptions = {
      runnerInstanceId: `runner-${suffix}`,
      useRunnerd: true,
      runnerIngressAuthorized: true,
      managedGitHub: true,
      toolRefreshOnResume: true,
      managedAiAccountIdentity: "grant-google:user-1:secret-1:0",
      managedAiCredentialIdentity: "grant-google:user-1:gen-1",
    };

    // Turn 1: Code Mode disabled (cold)
    await executePaperclipNativeSession({
      ...sharedOptions,
      codeModeEnabled: false,
      runnerEnvironment: { ...baseEnv, PAPERCLIP_GITHUB_BROKER_TOKEN: "gh-tok-1" },
      runnerExecutionTarget: makeTarget("created") as never,
      db: createLeaseDb(turn1),
      execution: turn1,
    });
    // Turn 2: Code Mode disabled again (warm reuse allowed)
    await executePaperclipNativeSession({
      ...sharedOptions,
      codeModeEnabled: false,
      runnerEnvironment: { ...baseEnv, PAPERCLIP_GITHUB_BROKER_TOKEN: "gh-tok-2" },
      runnerExecutionTarget: makeTarget("resumed") as never,
      db: createLeaseDb(turn2, turn1),
      execution: turn2,
    });
    expect(observedExistingSessions[1]).toBe(warmSession);
    expect(createMcpSpy).toHaveBeenCalledTimes(1);

    // Turn 3: Code Mode toggled true -> warm session MUST be retired so tools re-register
    await executePaperclipNativeSession({
      ...sharedOptions,
      codeModeEnabled: true,
      runnerEnvironment: { ...baseEnv, PAPERCLIP_GITHUB_BROKER_TOKEN: "gh-tok-3" },
      runnerExecutionTarget: makeTarget("created") as never,
      db: createLeaseDb(turn3, turn2),
      execution: turn3,
    });
    expect(observedExistingSessions[2]).toBeUndefined();
    expect(closeWarm).toHaveBeenCalledTimes(1);
    expect(createMcpSpy).toHaveBeenCalledTimes(2);

    // Turn 4: Code Mode toggled back false -> warm session MUST be retired again
    await executePaperclipNativeSession({
      ...sharedOptions,
      codeModeEnabled: false,
      runnerEnvironment: { ...baseEnv, PAPERCLIP_GITHUB_BROKER_TOKEN: "gh-tok-4" },
      runnerExecutionTarget: makeTarget("created") as never,
      db: createLeaseDb(turn4, turn3),
      execution: turn4,
    });
    expect(observedExistingSessions[3]).toBeUndefined();
    expect(closeWarm).toHaveBeenCalledTimes(2);
    expect(createMcpSpy).toHaveBeenCalledTimes(3);
  });

  it("registers credential handoff on the rotated lease before rebind and routes live writeback to that lease on warm attach", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-direct-attach-lease-rotation-"));
    tempDirs.push(root);
    await mkdir(join(root, "state"), { recursive: true });
    await mkdir(join(root, "instructions"), { recursive: true });
    await writeFile(join(root, "instructions", "AGENTS.md"), "# instructions\n", "utf8");
    const home1 = join(root, "cred-home-turn-1");
    const home2 = join(root, "cred-home-turn-2");
    await mkdir(home1, { recursive: true });
    await mkdir(home2, { recursive: true });
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(root, "state"));
    vi.spyOn(antigravityRelease, "antigravityReleasePending").mockReturnValue(false);
    vi.spyOn(antigravityConnectionPolicy, "antigravityConnectionRefusal").mockReturnValue(null);
    vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({ kind: "no_prior_execution" });
    vi.spyOn(runtimeApi, "resolveLocalRuntimeApiUrl").mockReturnValue("http://127.0.0.1:3100");
    vi.spyOn(heartbeatRunEvents, "appendHeartbeatRunEvent").mockResolvedValue(undefined as never);
    vi.spyOn(assignedMcpModule, "getAssignedMcpGateway").mockReturnValue({} as never);
    const createMcpSpy = vi.spyOn(assignedMcpModule, "createAssignedMcpTools").mockResolvedValue({
      definitions: () => [],
      has: () => false,
      execute: async () => ({}),
      close: vi.fn(),
    } as unknown as Awaited<ReturnType<typeof assignedMcpModule.createAssignedMcpTools>>);

    const accountIdentity = "grant-google:user-1:secret-1:0";
    const prepareCredsSpy = vi.spyOn(pluginCredentialsModule, "preparePluginRunnerCredentials").mockResolvedValue({
      accountIdentity,
      credential: { type: "auth-file", provider: "antigravity", content: "{\"access_token\":\"tok\"}" },
      writeback: { mode: "live", requiresGoogleGeneration: true },
    } as Awaited<ReturnType<typeof pluginCredentialsModule.preparePluginRunnerCredentials>>);

    const callOrder: string[] = [];
    const registerHandoffSpy = vi.spyOn(pluginTaskCredentialWriteback, "registerPluginTaskCredentialHandoff")
      .mockImplementation(async (_db, scope) => {
        callOrder.push(`register:${scope.leaseId}`);
      });
    const syncHandoffSpy = vi.spyOn(pluginTaskCredentialWriteback, "syncPluginTaskCredentialHandoff")
      .mockImplementation(async (_db, scope) => {
        callOrder.push(`sync:${scope.leaseId}`);
        return "rotated";
      });

    const suffix = "direct-attach-lease-rotation";
    const turn1 = createWarmExecution(root, suffix, `run-${suffix}-1`);
    const turn2 = createWarmExecution(root, suffix, `run-${suffix}-2`);
    const warmSession = { close: vi.fn(async () => undefined) };
    const createOwner = pluginTaskRuntime.createPluginRunnerTaskOwner;
    const rebind = vi.fn((next: { authorityRunId?: string; onCredentialsUpdated?: (event: PrpEvent) => Promise<void> }) => {
      callOrder.push(`rebind:${next.authorityRunId ?? "none"}`);
    });
    vi.spyOn(pluginTaskRuntime, "createPluginRunnerTaskOwner").mockImplementation((ownerInput) => ({
      ...createOwner(ownerInput),
      rebind,
    }));

    const observedExistingSessions: unknown[] = [];
    const leaseByRunId = new Map<string, string>([
      [turn1.binding.runId, "lease-direct-1"],
      [turn2.binding.runId, "lease-direct-2"],
    ]);
    mockRunnerState.execute.mockReset().mockImplementation(async (options: {
      input: NativeExecutionInput;
      existingSession?: unknown;
      onSession?: (session: unknown) => Promise<void>;
    }) => {
      observedExistingSessions.push(options.existingSession);
      const stateRoot = scopedRunnerdStateRoot(options.input);
      await mkdir(join(stateRoot, "control-plane"), { recursive: true });
      const identity = {
        companyId: options.input.binding.companyId,
        agentId: options.input.binding.agentId,
        issueId: options.input.binding.issueId,
        runId: options.input.binding.runId,
        sessionId: options.input.session.normalizedSessionId,
        normalizedSessionId: options.input.session.normalizedSessionId,
        executionWorkspaceId: options.input.binding.executionWorkspaceId,
        runnerInstanceId: `runner-${suffix}`,
        environmentLeaseId: leaseByRunId.get(options.input.binding.runId) ?? "lease-direct-1",
      };
      await writeFile(
        join(stateRoot, "control-plane", "control-plane-state.json"),
        JSON.stringify({
          schema: "paperclip.runner.durable.control-plane-state.v1",
          identity,
          commands: [{ status: "completed" }],
          committedEvents: [{ eventType: "run.terminal", envelope: identity }],
        }),
        "utf8",
      );
      await options.onSession?.(warmSession);
      return {
        result: { summary: "done" },
        terminal: { runTerminalState: "succeeded" },
        turnId: `turn-${options.input.binding.runId}`,
        normalizedSessionId: options.input.session.normalizedSessionId,
        providerSessionId: "provider-session-1",
        driverKind: "acpx_runtime",
        driverVersion: "1",
        nativeEventCount: 1,
        highestContiguousSourceSeq: 1,
        usage: null,
      };
    });

    const runnerTask = vi.fn(async (op: { kind: string }) =>
      op.kind === "describe"
        ? {
            kind: "description",
            taskId: "task-direct-1",
            warmTaskVersion: 1,
            launchPreparationVersion: 1,
            projectAuthCheckVersion: 1,
            releaseResumeVersion: 1,
            executionContextVersion: 1,
            githubCredentialBrokerVersion: 1,
            runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
          }
        : { kind: "accepted", taskId: "task-direct-1" },
    );
    const makeTarget = (outcome: "created" | "resumed", leaseId: string) => ({
      kind: "remote" as const,
      transport: "sandbox" as const,
      environmentId: "env-unikraft",
      remoteCwd: "/workspace",
      leaseId,
      sandboxLeaseAcquisition: { outcome, providerLeaseId: "task-direct-1" },
      runnerTask: runnerTask as never,
    });
    const baseEnv = {
      PAPERCLIP_NATIVE_MCP_URL: "https://control.paperclip.test/mcp/gateways/gw_123",
      PAPERCLIP_NATIVE_MCP_NAME: "paperclip",
      PAPERCLIP_NATIVE_MCP_TOKEN: "tok_v1",
      PAPERCLIP_GITHUB_BROKER_URL: "https://control.paperclip.test/github",
    };
    const writeback = {
      grantId: "11111111-1111-4111-8111-111111111111",
      secretId: "22222222-2222-4222-8222-222222222222",
      sessionEpoch: 0,
      versionSelector: "latest" as const,
      google: { credentialSha256: "b".repeat(64) },
    };
    const sharedOptions = {
      runnerInstanceId: `runner-${suffix}`,
      useRunnerd: true,
      runnerIngressAuthorized: true,
      managedGitHub: true,
      toolRefreshOnResume: true,
      managedAiAccountIdentity: accountIdentity,
      managedAiCredentialIdentity: "grant-google:user-1:gen-1",
      managedAiCredentialWriteback: writeback,
    };

    // Turn 1 (cold): registers handoff on lease-direct-1
    await executePaperclipNativeSession({
      ...sharedOptions,
      managedAiCredentialHome: home1,
      runnerEnvironment: { ...baseEnv, PAPERCLIP_GITHUB_BROKER_TOKEN: "gh-tok-1" },
      runnerExecutionTarget: makeTarget("created", "lease-direct-1") as never,
      db: createLeaseDb(turn1, undefined, "lease-direct-1"),
      execution: turn1,
    });
    expect(registerHandoffSpy).toHaveBeenCalledTimes(1);
    expect(registerHandoffSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      { companyId: turn1.binding.companyId, leaseId: "lease-direct-1" },
      accountIdentity,
      writeback,
      "antigravity",
    );

    // Turn 2 (warm direct attach with rotated temp home + rotated leaseId):
    // skips MCP discovery & credential prep, registers handoff on lease-direct-2 BEFORE rebind
    const describeCount = () => runnerTask.mock.calls.filter(([op]) => op.kind === "describe").length;
    expect(hasIdleWarmPluginTaskSession("task-direct-1")).toBe(true);
    expect(hasIdleWarmPluginTaskSession("task-direct-other")).toBe(false);
    prefetchPluginTaskDescriptionForRun(turn2.binding.runId, "task-direct-1", runnerTask({ kind: "describe" }) as never);
    const describesBeforeTurn2 = describeCount();
    await executePaperclipNativeSession({
      ...sharedOptions,
      managedAiCredentialHome: home2,
      runnerEnvironment: { ...baseEnv, PAPERCLIP_GITHUB_BROKER_TOKEN: "gh-tok-2" },
      runnerExecutionTarget: makeTarget("resumed", "lease-direct-2") as never,
      db: createLeaseDb(turn2, turn1, "lease-direct-2"),
      execution: turn2,
    });
    expect(describeCount()).toBe(describesBeforeTurn2);
    expect(observedExistingSessions[1]).toBe(warmSession);
    expect(createMcpSpy).toHaveBeenCalledTimes(1);
    expect(prepareCredsSpy).toHaveBeenCalledTimes(1);
    expect(registerHandoffSpy).toHaveBeenCalledTimes(2);
    expect(registerHandoffSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      { companyId: turn2.binding.companyId, leaseId: "lease-direct-2" },
      accountIdentity,
      writeback,
      "antigravity",
    );
    expect(rebind).toHaveBeenCalledTimes(1);
    expect(callOrder.indexOf("register:lease-direct-2")).toBeGreaterThan(-1);
    expect(callOrder.indexOf(`rebind:${turn2.binding.runId}`)).toBeGreaterThan(
      callOrder.indexOf("register:lease-direct-2"),
    );

    // Live credential update on the rebound owner synchronizes writeback against lease-direct-2
    const reboundOnCredentialsUpdated = rebind.mock.calls[0]?.[0]?.onCredentialsUpdated;
    expect(reboundOnCredentialsUpdated).toBeTypeOf("function");
    await reboundOnCredentialsUpdated!({
      schema: "paperclip.prp.event.v3",
      schemaVersion: 3,
      sourceInstanceId: `runner-${suffix}`,
      sourceEventId: `runner-${suffix}:1`,
      sourceSeq: 1,
      sourceKind: "runner",
      runId: turn2.binding.runId,
      normalizedSessionId: turn2.session.normalizedSessionId!,
      eventType: "auth.credentials.updated",
      priority: 0,
      emittedAt: new Date().toISOString(),
      payload: {
        schema: "paperclip.auth.credentials.updated.v1",
        provider: "antigravity",
        bindingId: "harness-auth",
        revision: 1,
        detection: "credential_store",
      },
    });
    expect(syncHandoffSpy).toHaveBeenCalledTimes(1);
    expect(syncHandoffSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      {
        companyId: turn2.binding.companyId,
        leaseId: "lease-direct-2",
        expectedTaskId: "task-direct-1",
      },
      expect.any(Function),
    );
  });
});
