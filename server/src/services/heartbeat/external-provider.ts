import { configuredExternalProvider, requireExternalPlacement } from "../external-agent-placement.js";
import { parseObject } from "../../adapters/utils.js";
import { parseNativeExecutionInput, type NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";

/** Provider placement is distinct from access to a task's workspace. */
export function heartbeatExternalProvider(input: {
  run: { runtimeMode: string | null; runnerProfileJson: unknown };
  agent: { adapterType: string; adapterConfig: unknown };
}): "openai_dot" | "grok_bot" | "muse" | null {
  const profile = parseObject(input.run.runnerProfileJson);
  const persisted = input.run.runtimeMode === "native" ? profile.nativeExecutionInput : undefined;
  // Recovery follows the admitted execution. New configuration cannot redirect it.
  if (persisted !== undefined) {
    const provider = parseNativeExecutionInput(persisted).provider.kind;
    return provider === "openai_dot" || provider === "grok_bot" || provider === "muse" ? provider : null;
  }
  const request = parseObject(profile.interactiveAssignment);
  if (Object.prototype.hasOwnProperty.call(profile, "interactiveAssignment")) {
    return requireExternalPlacement(input.agent, request.provider);
  }
  return configuredExternalProvider(input.agent);
}

export function nativeRuntimeHasInstructionFilesystem(backend: string): boolean {
  return !["claude_managed_agents_api", "aws_agentcore_harness_api", "azure_foundry_agent_api", "openai_dot_mcp", "grok_bot_mcp", "muse_external"].includes(backend);
}

type TaskWorkspaceExecution = Exclude<NativeExecutionInput, {
  schema: "paperclip.native-execution-input.v6" | "paperclip.native-execution-input.v8";
}>;

export function nativeExecutionUsesTaskWorkspace(execution: NativeExecutionInput | null): execution is TaskWorkspaceExecution {
  return execution !== null && execution.schema !== "paperclip.native-execution-input.v6"
    && execution.schema !== "paperclip.native-execution-input.v8"
    && execution.provider.kind !== "cursor_cloud"
    && execution.provider.kind !== "azure_foundry";
}
