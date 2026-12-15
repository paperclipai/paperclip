import { describe, expect, it, vi } from "vitest";
import {
  resolveRunnerEnvironmentForRun,
  resolveWarmRunnerIdleTimeoutMsForRun,
  runnerLifecycleDefaultNeedsLeaseProbe,
} from "../runner-environment-lifecycle.js";
import { resolveHeartbeatNativeLifecyclePolicy } from "../heartbeat/native-lifecycle.js";
import { createPluginRunnerTaskOwner } from "./plugin-runner-task.js";
import { preparePluginRunnerCredentials } from "./plugin-runner-credentials.js";

describe("Antigravity warm session lifecycle and credential-change retirement", () => {
  const antigravityConfig = {
    provider: "acpx",
    acpxAgent: "antigravity",
    model: "gemini-4-neon-medium",
    lifecycleMode: "warm",
  };

  it("selects warm runnerLifecycleMode on Unikraft-style plugin task environments and reusable remote sandboxes", () => {
    const unikraftEnv = {
      driver: "plugin" as const,
      config: {
        pluginKey: "unikraft",
        driverKey: "unikraft-tasks",
        driverConfig: {},
        runnerLifecycleMode: "warm",
      },
    };
    const resolvedPlugin = resolveRunnerEnvironmentForRun(
      unikraftEnv,
      "paperclip_runner",
      antigravityConfig,
      undefined,
      "grant-google:user-1:gen-1",
    );
    expect(resolvedPlugin.config).toMatchObject({
      runnerLifecycleMode: "warm",
      runnerIdleTimeoutMs: 300_000,
    });
    expect(
      resolveHeartbeatNativeLifecyclePolicy({
        adapterType: "paperclip_runner",
        backend: "acpx_runtime",
        acpxAgent: "antigravity",
        agentMode: "warm",
        agentIdleTimeoutMs: undefined,
        environmentPolicy: { mode: "warm", idleTimeoutMs: 300_000 },
        managedAiSelected: true,
        managedAiAttribution: { provider: "google", method: "api_key" },
        taskOwned: true,
      }),
    ).toEqual({ mode: "warm", idleTimeoutMs: 300_000 });

    const sandboxEnv = {
      driver: "sandbox" as const,
      config: { provider: "daytona", reuseLease: false },
    };
    const inheritingAntigravity = {
      provider: "acpx",
      acpxAgent: "antigravity",
      model: "gemini-4-neon-medium",
    };
    expect(
      runnerLifecycleDefaultNeedsLeaseProbe(
        sandboxEnv,
        "paperclip_runner",
        inheritingAntigravity,
        undefined,
        "grant-google:user-1:gen-1",
      ),
    ).toBe(true);
    const resolvedSandbox = resolveRunnerEnvironmentForRun(
      sandboxEnv,
      "paperclip_runner",
      inheritingAntigravity,
      undefined,
      "grant-google:user-1:gen-1",
      { reusableLeaseSupported: true },
    );
    expect(resolvedSandbox.config.reuseLease).toBe(true);
    expect(
      resolveWarmRunnerIdleTimeoutMsForRun(
        sandboxEnv,
        "paperclip_runner",
        inheritingAntigravity,
        undefined,
        { reusableLeaseSupported: true, managedAiCredentialIdentity: "grant-google:user-1:gen-1" },
      ),
    ).toBe(300_000);
  });

  it("rebinds a warm Antigravity plugin task on unchanged credentials and refuses rebind + retires on credential rotation", async () => {
    let stopped = false;
    const task = vi.fn(async (op: { kind: string; provider?: unknown; configurationId?: unknown }) => {
      if (op.kind === "check_project_auth") {
        return {
          kind: "project_auth",
          taskId: "unikraft-task-1",
          allowed: true,
          provider: op.provider,
          configurationId: op.configurationId,
        };
      }
      if (op.kind === "prepare") {
        return {
          kind: "prepared",
          taskId: "unikraft-task-1",
          launch: {
            configurationId: "cfg-1",
            requirementsDigest: `sha256:${"a".repeat(64)}`,
            provider: { kind: "acpx", agent: "antigravity" },
          },
        };
      }
      if (op.kind === "stop") {
        stopped = true;
        return { kind: "accepted", taskId: "unikraft-task-1" };
      }
      if (op.kind === "status") {
        return {
          kind: "status",
          taskId: "unikraft-task-1",
          phase: stopped ? "cancelled" : "running",
          executionStopped: stopped,
          sessionStateAvailable: stopped,
        };
      }
      return { kind: "accepted", taskId: "unikraft-task-1" };
    });

    const credentialsV1 = await preparePluginRunnerCredentials({
      provider: "antigravity",
      identity: "grant-google:user-1:gen-v1",
      accountIdentity: "grant-google:user-1:secret-1:0",
      environment: { GEMINI_API_KEY: "fixture-gemini-key-v1" },
    });
    const baseInput = {
      ...credentialsV1,
      taskId: "unikraft-task-1",
      task: task as never,
      projectIds: [],
      harness: "antigravity",
      projectAuthCheckVersion: 1 as const,
      warmTaskVersion: 1 as const,
      credentialIdentity: "grant-google:user-1:gen-v1",
      pollMs: 1,
    };
    const identity = {
      runnerInstanceId: "runner-1",
      environmentLeaseId: "lease-1",
      runId: "run-1",
      normalizedSessionId: "session-1",
      turnId: "turn-1",
      itemId: "item-1",
    };
    const owner = createPluginRunnerTaskOwner(baseInput);
    await owner.driver.prepareLaunch!({
      schema: "paperclip.runner.launch-requirements.v1",
      identity,
      provider: "acpx",
      model: "gemini-4-neon-medium",
      instructions: "Core policy",
      runtimeContext: null,
      settings: { acpxAgent: "antigravity" },
      approvalPolicy: "never",
      readOnly: false,
      preparedConversation: false,
      includeCollaborationModeInstructions: false,
    });

    const proc = owner.launcher({
      command: "unused",
      args: [],
      cwd: "/workspace",
      environment: {},
      nativeRunner: {
        identity,
        ticket: "synthetic-ticket",
        diagnosticsDirectory: "/controller/private/diagnostics",
        stateDirectory: "/state",
        runnerVersion: "fixture",
        runnerDigest: `sha256:${"a".repeat(64)}`,
        maxOutboxBytes: 262144,
        p0ReserveBytes: 65536,
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 300_000 },
      },
    });

    // Wait for initial submit to complete so the warm task is active.
    await owner.registration({} as never, "run-1");

    // Follow-up turn with the same Google credential identity rebinds cleanly without retiring the task.
    expect(() => owner.rebind({ ...baseInput })).not.toThrow();

    // Credential rotation or account change cannot rebind the warm owner; it must retire first.
    expect(() => owner.rebind({ ...baseInput, credentialIdentity: "grant-google:user-1:gen-v2" })).toThrow("cannot be rebound");
    expect(() => owner.rebind({ ...baseInput, accountIdentity: "grant-google:user-2:secret-2:0" })).toThrow("cannot be rebound");

    // Retiring the superseded warm task stops and completes it cleanly.
    const retired = await owner.retireSupersededTask();
    expect(retired).toBe(true);
    expect(owner.isRetired()).toBe(true);
    expect(task.mock.calls.map(([op]) => op.kind)).toEqual(
      expect.arrayContaining(["prepare", "submit", "stop", "status", "complete"]),
    );
    await proc.completion;
  });
});
