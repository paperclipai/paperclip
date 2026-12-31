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

function makeFreshWorkspaceFixture(overrides?: {
  agentId?: string;
  issueId?: string;
  workspaceId?: string;
  previousEnvId?: string;
  cwd?: string;
  projectId?: string | null;
  runnerTaskFreshWorkspace?: unknown;
}) {
  const agentId = overrides?.agentId ?? randomUUID();
  const issueId = overrides?.issueId ?? randomUUID();
  const workspaceId = overrides?.workspaceId ?? randomUUID();
  const previousEnvId = overrides?.previousEnvId ?? randomUUID();
  const runnerTaskFreshWorkspace =
    overrides && "runnerTaskFreshWorkspace" in overrides
      ? overrides.runnerTaskFreshWorkspace
      : {
          attemptId: workspaceId,
          sourceRunId: randomUUID(),
          previousWorkspaceId: null,
          recoverySnapshots: [],
        };

  return {
    agentId,
    issueId,
    workspaceId,
    previousEnvId,
    workspace: {
      id: workspaceId,
      providerType: "adapter_managed",
      sourceIssueId: issueId,
      status: "active",
      projectId: overrides?.projectId ?? null,
      projectWorkspaceId: null,
      repoUrl: null,
      branchName: null,
      strategyType: "project_primary",
      cwd: overrides?.cwd ?? `/workspaces/${workspaceId}`,
      metadata: {
        ...(runnerTaskFreshWorkspace !== undefined ? { runnerTaskFreshWorkspace } : {}),
        runnerTaskWorkspaceOwner: {
          agentId,
          environmentId: previousEnvId,
          pluginKey: "test.sandbox",
          driverKey: "first",
        },
      },
    },
  };
}

describe("evaluateRetainedPluginTaskWorkspaceOwnership", () => {
  it("detaches and replaces a projectless fresh task directory when the same agent switches plugin environments", () => {
    const { agentId, issueId, workspaceId, workspace } = makeFreshWorkspaceFixture();
    const nextEnvironment = makeEnvironment({
      pluginKey: "test.sandbox",
      driverKey: "second",
    });

    expect(
      evaluateRetainedPluginTaskWorkspaceOwnership({
        workspace,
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

  it("detaches and replaces a projectless fresh task directory when reassigned to a different agent on another environment of the same plugin", () => {
    const { issueId, workspaceId, workspace } = makeFreshWorkspaceFixture();
    const otherAgentId = randomUUID();
    const nextEnvironment = makeEnvironment({
      pluginKey: "test.sandbox",
      driverKey: "second",
    });

    expect(
      evaluateRetainedPluginTaskWorkspaceOwnership({
        workspace,
        agentId: otherAgentId,
        adapterType: "paperclip_runner",
        environment: nextEnvironment,
        allowDetachOnReassignment: true,
        canReplaceTaskDirectory: true,
        issueId,
        issueExecutionWorkspaceId: workspaceId,
      }),
    ).toBe("detach_and_replace");
  });

  it("rejects with mismatch when the target environment uses a different plugin", () => {
    const { agentId, issueId, workspaceId, workspace } = makeFreshWorkspaceFixture();

    expect(
      evaluateRetainedPluginTaskWorkspaceOwnership({
        workspace,
        agentId,
        adapterType: "paperclip_runner",
        environment: makeEnvironment({
          pluginKey: "other.plugin",
          driverKey: "second",
        }),
        allowDetachOnReassignment: true,
        canReplaceTaskDirectory: true,
        issueId,
        issueExecutionWorkspaceId: workspaceId,
      }),
    ).toBe("mismatch");
  });

  it("rejects with mismatch when replacement is disallowed, reassignment detach is disabled, or workspace is project-scoped", () => {
    const { agentId, issueId, workspaceId, workspace } = makeFreshWorkspaceFixture();
    const nextEnvironment = makeEnvironment({
      pluginKey: "test.sandbox",
      driverKey: "second",
    });

    expect(
      evaluateRetainedPluginTaskWorkspaceOwnership({
        workspace,
        agentId,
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
        workspace,
        agentId,
        adapterType: "paperclip_runner",
        environment: nextEnvironment,
        allowDetachOnReassignment: false,
        canReplaceTaskDirectory: true,
        issueId,
        issueExecutionWorkspaceId: workspaceId,
      }),
    ).toBe("mismatch");

    expect(
      evaluateRetainedPluginTaskWorkspaceOwnership({
        workspace: { ...workspace, projectId: randomUUID() },
        agentId,
        adapterType: "paperclip_runner",
        environment: nextEnvironment,
        allowDetachOnReassignment: true,
        canReplaceTaskDirectory: true,
        issueId,
        issueExecutionWorkspaceId: workspaceId,
      }),
    ).toBe("mismatch");
  });

  it("rejects with mismatch when fresh metadata is malformed, stale, or cwd does not match the fresh workspace path", () => {
    const nextEnvironment = makeEnvironment({
      pluginKey: "test.sandbox",
      driverKey: "second",
    });

    for (const badFresh of [
      true,
      null,
      false,
      "",
      { attemptId: randomUUID() },
      {
        attemptId: randomUUID(),
        sourceRunId: randomUUID(),
        previousWorkspaceId: null,
        recoverySnapshots: [],
      },
    ]) {
      const { agentId, issueId, workspaceId, workspace } = makeFreshWorkspaceFixture({
        runnerTaskFreshWorkspace: badFresh,
      });
      expect(
        evaluateRetainedPluginTaskWorkspaceOwnership({
          workspace,
          agentId,
          adapterType: "paperclip_runner",
          environment: nextEnvironment,
          allowDetachOnReassignment: true,
          canReplaceTaskDirectory: true,
          issueId,
          issueExecutionWorkspaceId: workspaceId,
        }),
      ).toBe("mismatch");
    }

    const { agentId, issueId, workspaceId, workspace } = makeFreshWorkspaceFixture();
    expect(
      evaluateRetainedPluginTaskWorkspaceOwnership({
        workspace: { ...workspace, cwd: `/workspaces/${issueId}` },
        agentId,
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
