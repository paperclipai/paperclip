import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildNativeExecutionInput } from "./native-execution-input.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";
import { resolveProviderApiPlacement } from "./provider-api-placement.js";
import { evaluateExecutionAllowlist } from "../execution-allowlist.js";

const placement = { kind: "provider_api", provider: "cursor_cloud", controller: "paperclip" };
const foundryPlacement = { kind: "provider_api", provider: "azure_foundry", controller: "paperclip" };
const awsPlacement = { kind: "provider_api", provider: "aws_agentcore", controller: "paperclip" };
const foundryConnectionId = "00000000-0000-4000-8000-000000000099";
const awsRuntimeArn = "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/strands_agent-abc123";
const agent = { adapterType: "paperclip_runner", adapterConfig: {
  provider: "cursor_cloud", model: "caller-model", repoUrl: "https://github.com/example/qualification",
} };
const foundryAgent = { adapterType: "paperclip_runner", adapterConfig: {
  provider: "azure_foundry", connectionId: foundryConnectionId, foundryAgentName: "pc-langgraph-architect",
  foundryProtocol: "responses", enablePaperclipMcp: true,
} };
const awsRuntimeAgent = { adapterType: "paperclip_runner", adapterConfig: {
  provider: "aws_agentcore", agentCoreMode: "runtime", connectionId: foundryConnectionId,
  runtimeArn: awsRuntimeArn, agentCoreAgentName: "strands_agent", agentCoreProtocol: "invocations",
  enablePaperclipMcp: true,
} };
function execution(provider: "cursor_cloud" | "azure_foundry" | "aws_agentcore" | "codex") {
  return buildNativeExecutionInput({ companyId: randomUUID(), agentId: randomUUID(), runId: randomUUID(), provider,
    model: provider === "azure_foundry" || provider === "aws_agentcore" ? null : "caller-model",
    ...(provider === "cursor_cloud" ? { cursorCloud: { schema: "paperclip.cursor-cloud.config.v1" as const, repos: [{ url: "https://github.com/example/qualification" }] } } : {}),
    ...(provider === "azure_foundry" ? {
      azureFoundryProfile: {
        profileId: `${foundryConnectionId}:pc-langgraph-architect`,
        connectionId: foundryConnectionId,
        projectEndpoint: "https://pcfoundry.services.ai.azure.com/api/projects/paperclip-e2e",
        agentName: "pc-langgraph-architect",
        protocol: "responses" as const,
        enablePaperclipMcp: true,
      },
      maxEstimatedSessionCostUsd: 25,
    } : {}),
    ...(provider === "aws_agentcore" ? {
      awsAgentCoreRuntimeProfile: {
        profileId: `${foundryConnectionId}:strands_agent`,
        connectionId: foundryConnectionId,
        region: "us-east-1",
        runtimeArn: awsRuntimeArn,
        agentName: "strands_agent",
        protocol: "invocations" as const,
        enablePaperclipMcp: true,
      },
      maxEstimatedSessionCostUsd: 25,
    } : {}),
    issue: { id: randomUUID(), identifier: "API-1", title: "Bound task", description: null, workMode: "standard" },
    taskPrompt: "Complete the task", normalizedSessionId: randomUUID(),
    workspace: { id: randomUUID(), cwd: "/private/controller", repoUrl: null, repoRef: null, branchName: null },
    completionContract: { id: randomUUID(), sha256: `sha256:${"a".repeat(64)}`, schemaVersion: "paperclip.run-result.v1",
      contract: { revision: "1", objective: "Complete the task", criteria: [{ id: "objective", requirement: "Complete the task" }] } },
    runtimeContext: nativeRuntimeContextFixture(),
  });
}

describe("provider API controller placement", () => {
  it("derives API placement only from a validated native Cursor contract while local agent code stays denied", () => {
    expect(resolveProviderApiPlacement({ agent })).toEqual(placement);
    expect(resolveProviderApiPlacement({ agent: { ...agent, adapterType: "cursor_cloud" } })).toBeNull();
    expect(resolveProviderApiPlacement({ agent: { ...agent, adapterConfig: { provider: "codex", executionPlacement: placement } } })).toBeNull();
    expect(evaluateExecutionAllowlist({ managedSandboxOnly: true }, { driver: "local", provider: null }).allowed).toBe(false);
  });
  it.each(["command", "extraArgs", "cwd", "workspaceStrategy", "workspaceRuntime", "executionPlacement", "providerApiPlacement", "controllerPlacement", "apiOnly"])("refuses configurable host authority through %s", key => {
    expect(() => resolveProviderApiPlacement({ agent: { ...agent, adapterConfig: { ...agent.adapterConfig, [key]: key === "extraArgs" ? ["--execute"] : "injected" } } })).toThrow();
  });
  it("requires exact model and refuses unrelated environment or a preconfigured home", () => {
    for (const patch of [{ model: "" }, { env: { NODE_OPTIONS: "--require=untrusted" } }, { homeMode: "preconfigured" }]) {
      expect(() => resolveProviderApiPlacement({ agent: { ...agent, adapterConfig: { ...agent.adapterConfig, ...patch } } })).toThrow();
    }
  });
  it("restores the admitted provider rather than reinterpreting a later agent configuration", () => {
    const nativeExecutionInput = execution("cursor_cloud");
    const run = { runtimeMode: "native", runnerProfileJson: { backend: "cursor_cloud_api", executionPlacement: placement, nativeExecutionInput } };
    expect(resolveProviderApiPlacement({ agent: { ...agent, adapterConfig: { provider: "codex" } }, run })).toEqual(placement);
    expect(() => resolveProviderApiPlacement({ agent, run: { ...run, runnerProfileJson: { ...run.runnerProfileJson, backend: "codex_app_server" } } })).toThrow("binding_mismatch");
    expect(() => resolveProviderApiPlacement({ agent, run: { ...run, runnerProfileJson: { ...run.runnerProfileJson, nativeExecutionInput: execution("codex") } } })).toThrow("binding_mismatch");
    expect(resolveProviderApiPlacement({ agent, run: { runtimeMode: "native", runnerProfileJson: { nativeExecutionInput: execution("codex") } } })).toBeNull();
  });
  it("binds historical Cursor input to its backend and recorded driver before granting API placement", () => {
    const nativeExecutionInput = execution("cursor_cloud");
    const run = { runtimeMode: "native", driverKind: "cursor_cloud_api", runnerProfileJson: { backend: "cursor_cloud_api", nativeExecutionInput } };
    expect(resolveProviderApiPlacement({ agent, run })).toEqual(placement);
    expect(resolveProviderApiPlacement({ agent, run: { ...run, driverKind: null } })).toEqual(placement);
    expect(resolveProviderApiPlacement({ agent, run: { ...run, driverKind: null, runnerProfileJson: { nativeExecutionInput } } })).toEqual(placement);
    expect(() => resolveProviderApiPlacement({ agent, run: { ...run, runnerProfileJson: { ...run.runnerProfileJson, backend: "codex_app_server" } } })).toThrow("binding_mismatch");
    expect(() => resolveProviderApiPlacement({ agent, run: { ...run, driverKind: "codex_app_server" } })).toThrow("binding_mismatch");
  });

  it("derives and restores Microsoft Foundry API placement while refusing host authority overrides", () => {
    expect(resolveProviderApiPlacement({ agent: foundryAgent })).toEqual(foundryPlacement);
    // Regression: configs saved by earlier normalizePaperclipRunnerAdapterConfig versions carry codexPermissionMode: "never".
    expect(resolveProviderApiPlacement({
      agent: { ...foundryAgent, adapterConfig: { ...foundryAgent.adapterConfig, codexPermissionMode: "never", lifecycleMode: "per_turn" } },
    })).toEqual(foundryPlacement);
    expect(() => resolveProviderApiPlacement({
      agent: { ...foundryAgent, adapterConfig: { ...foundryAgent.adapterConfig, codexPermissionMode: "on-request" } },
    })).toThrow();
    for (const key of ["command", "extraArgs", "cwd", "workspaceStrategy", "workspaceRuntime", "executionPlacement", "providerApiPlacement", "controllerPlacement", "apiOnly"]) {
      expect(() => resolveProviderApiPlacement({
        agent: { ...foundryAgent, adapterConfig: { ...foundryAgent.adapterConfig, [key]: key === "extraArgs" ? ["--execute"] : "injected" } },
      })).toThrow();
    }
    for (const patch of [{ foundryAgentName: "" }, { env: { NODE_OPTIONS: "--require=untrusted" } }, { homeMode: "preconfigured" }, { lifecycleMode: "warm" }]) {
      expect(() => resolveProviderApiPlacement({
        agent: { ...foundryAgent, adapterConfig: { ...foundryAgent.adapterConfig, ...patch } },
      })).toThrow();
    }
    const nativeExecutionInput = execution("azure_foundry");
    const run = {
      runtimeMode: "native",
      driverKind: "azure_foundry_agent_api",
      runnerProfileJson: { backend: "azure_foundry_agent_api", executionPlacement: foundryPlacement, nativeExecutionInput },
    };
    expect(resolveProviderApiPlacement({ agent: { adapterType: "paperclip_runner", adapterConfig: { provider: "codex" } }, run })).toEqual(foundryPlacement);
    expect(() => resolveProviderApiPlacement({ agent: foundryAgent, run: { ...run, driverKind: "cursor_cloud_api" } })).toThrow("binding_mismatch");
    expect(() => resolveProviderApiPlacement({
      agent: foundryAgent,
      run: { ...run, runnerProfileJson: { ...run.runnerProfileJson, executionPlacement: placement } },
    })).toThrow("binding_mismatch");
  });

  it("derives and restores AWS AgentCore Runtime API placement without requiring a sandbox environment lease", () => {
    expect(resolveProviderApiPlacement({ agent: awsRuntimeAgent })).toEqual(awsPlacement);
    const nativeExecutionInput = execution("aws_agentcore");
    expect(nativeExecutionInput.session.driverKind).toBe("aws_agentcore_runtime_api");
    const run = {
      runtimeMode: "native",
      driverKind: "aws_agentcore_runtime_api",
      runnerProfileJson: { backend: "aws_agentcore_runtime_api", executionPlacement: awsPlacement, nativeExecutionInput },
    };
    expect(resolveProviderApiPlacement({ agent: { adapterType: "paperclip_runner", adapterConfig: { provider: "codex" } }, run })).toEqual(awsPlacement);
    expect(() => resolveProviderApiPlacement({ agent: awsRuntimeAgent, run: { ...run, driverKind: "azure_foundry_agent_api" } })).toThrow("binding_mismatch");
  });
});
