import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { evaluateRetainedPluginTaskWorkspaceOwnership } from "./project-workspace-provider.js";

function makeEnvironment(overrides?: {
  id?: string;
  driver?: "local" | "ssh" | "sandbox" | "plugin";
  pluginKey?: string;
  driverKey?: string;
}) {
  const driver = overrides?.driver ?? "plugin";
  return {
    id: overrides?.id ?? randomUUID(),
    driver,
    config:
      driver === "plugin"
        ? {
            pluginKey: overrides?.pluginKey ?? "test.sandbox",
            driverKey: overrides?.driverKey ?? "first",
          }
        : {},
  };
}

describe("evaluateRetainedPluginTaskWorkspaceOwnership", () => {
  it("detaches and replaces a projectless fresh task directory when the same agent switches plugin environments", () => {
    const agentId = randomUUID();
    const issueId = randomUUID();
    const workspaceId = randomUUID();
    const previousEnvId = randomUUID();
    const nextEnvId = randomUUID();

    const makeFreshWorkspace = (freshValue: unknown, cwd = `/workspaces/${workspaceId}`) => ({
      id: workspaceId,
      providerType: "adapter_managed",
      sourceIssueId: issueId,
      status: "active",
      projectId: null,
      projectWorkspaceId: null,
      repoUrl: null,
      branchName: null,
      strategyType: "project_primary",
      cwd,
      metadata: {
        runnerTaskFreshWorkspace: freshValue,
        runnerTaskWorkspaceOwner: {
          agentId,
          environmentId: previousEnvId,
          pluginKey: "test.sandbox",
          driverKey: "first",
        },
      },
    });

    const nextEnvironment = makeEnvironment({
      id: nextEnvId,
      pluginKey: "test.sandbox",
      driverKey: "second",
    });

    expect(
      evaluateRetainedPluginTaskWorkspaceOwnership({
        workspace: makeFreshWorkspace(true),
        agentId,
        adapterType: "paperclip_runner",
        environment: nextEnvironment,
        allowDetachOnReassignment: true,
        canReplaceTaskDirectory: true,
        issueId,
        issueExecutionWorkspaceId: workspaceId,
      }),
    ).toBe("detach_and_replace");

    expect(
      evaluateRetainedPluginTaskWorkspaceOwnership({
        workspace: makeFreshWorkspace({
          attemptId: workspaceId,
          sourceRunId: randomUUID(),
          previousWorkspaceId: null,
          recoverySnapshots: [],
        }),
        agentId,
        adapterType: "paperclip_runner",
        environment: nextEnvironment,
        allowDetachOnReassignment: true,
        canReplaceTaskDirectory: true,
        issueId,
        issueExecutionWorkspaceId: workspaceId,
      }),
    ).toBe("detach_and_replace");
  });

  it("still rejects with mismatch when a different agent runs in a different environment or when explicit selection / recovery / project scope blocks replacement", () => {
    const ownerAgentId = randomUUID();
    const otherAgentId = randomUUID();
    const issueId = randomUUID();
    const workspaceId = randomUUID();
    const previousEnvId = randomUUID();
    const nextEnvId = randomUUID();

    const baseWorkspace = {
      id: workspaceId,
      providerType: "adapter_managed",
      sourceIssueId: issueId,
      status: "active",
      projectId: null,
      projectWorkspaceId: null,
      repoUrl: null,
      branchName: null,
      strategyType: "project_primary",
      cwd: `/workspaces/${workspaceId}`,
      metadata: {
        runnerTaskFreshWorkspace: true,
        runnerTaskWorkspaceOwner: {
          agentId: ownerAgentId,
          environmentId: previousEnvId,
          pluginKey: "test.sandbox",
          driverKey: "first",
        },
      },
    };

    const nextEnvironment = makeEnvironment({
      id: nextEnvId,
      pluginKey: "test.sandbox",
      driverKey: "second",
    });

    // Different agent in a different environment must still be rejected.
    expect(
      evaluateRetainedPluginTaskWorkspaceOwnership({
        workspace: baseWorkspace,
        agentId: otherAgentId,
        adapterType: "paperclip_runner",
        environment: nextEnvironment,
        allowDetachOnReassignment: true,
        canReplaceTaskDirectory: true,
        issueId,
        issueExecutionWorkspaceId: workspaceId,
      }),
    ).toBe("mismatch");

    // Different pluginKey must still be rejected.
    expect(
      evaluateRetainedPluginTaskWorkspaceOwnership({
        workspace: baseWorkspace,
        agentId: ownerAgentId,
        adapterType: "paperclip_runner",
        environment: makeEnvironment({
          id: nextEnvId,
          pluginKey: "other.plugin",
          driverKey: "second",
        }),
        allowDetachOnReassignment: true,
        canReplaceTaskDirectory: true,
        issueId,
        issueExecutionWorkspaceId: workspaceId,
      }),
    ).toBe("mismatch");

    // Disallowed replacement (e.g. explicit workspaceSelection) or immutable recovery must still be rejected.
    expect(
      evaluateRetainedPluginTaskWorkspaceOwnership({
        workspace: baseWorkspace,
        agentId: ownerAgentId,
        adapterType: "paperclip_runner",
        environment: nextEnvironment,
        allowDetachOnReassignment: true,
        canReplaceTaskDirectory: false,
        issueId,
        issueExecutionWorkspaceId: workspaceId,
      }),
    ).toBe("mismatch");

    expect(
      evaluateRetainedPluginTaskWorkspaceOwnership({
        workspace: baseWorkspace,
        agentId: ownerAgentId,
        adapterType: "paperclip_runner",
        environment: nextEnvironment,
        allowDetachOnReassignment: false,
        canReplaceTaskDirectory: true,
        issueId,
        issueExecutionWorkspaceId: workspaceId,
      }),
    ).toBe("mismatch");

    // Project-scoped fresh workspace must still be rejected.
    expect(
      evaluateRetainedPluginTaskWorkspaceOwnership({
        workspace: { ...baseWorkspace, projectId: randomUUID() },
        agentId: ownerAgentId,
        adapterType: "paperclip_runner",
        environment: nextEnvironment,
        allowDetachOnReassignment: true,
        canReplaceTaskDirectory: true,
        issueId,
        issueExecutionWorkspaceId: workspaceId,
      }),
    ).toBe("mismatch");

    // Stale fresh attemptId or mismatched cwd must still be rejected.
    expect(
      evaluateRetainedPluginTaskWorkspaceOwnership({
        workspace: {
          ...baseWorkspace,
          metadata: {
            ...baseWorkspace.metadata,
            runnerTaskFreshWorkspace: { attemptId: randomUUID() },
          },
        },
        agentId: ownerAgentId,
        adapterType: "paperclip_runner",
        environment: nextEnvironment,
        allowDetachOnReassignment: true,
        canReplaceTaskDirectory: true,
        issueId,
        issueExecutionWorkspaceId: workspaceId,
      }),
    ).toBe("mismatch");

    expect(
      evaluateRetainedPluginTaskWorkspaceOwnership({
        workspace: { ...baseWorkspace, cwd: `/workspaces/${issueId}` },
        agentId: ownerAgentId,
        adapterType: "paperclip_runner",
        environment: nextEnvironment,
        allowDetachOnReassignment: true,
        canReplaceTaskDirectory: true,
        issueId,
        issueExecutionWorkspaceId: workspaceId,
      }),
    ).toBe("mismatch");
  });
});
