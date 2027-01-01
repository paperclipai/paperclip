import type { NativeExecutionInput, NativeRuntimeContextSnapshot } from "../../vendor/paperclip-runner/index.js";

// Only fresh executions opt in. Old checkpoints must retain name-based dispatch.
export const LIVE_APP_CONTRACT = "paperclip.live-apps.v1";
export const NO_APP_CONTRACT = "paperclip.no-apps.v1";

export function usesLiveApps(execution: NativeExecutionInput) {
  return "runtimeContext" in execution && liveAppContext(execution.runtimeContext);
}

export function liveAppContext(context: NativeRuntimeContextSnapshot) {
  return context.mcp.assignmentSetId === LIVE_APP_CONTRACT;
}

export function needsLegacyGateway(execution: NativeExecutionInput) {
  if ("homeMode" in execution && execution.homeMode === "preconfigured") return false;
  return !("runtimeContext" in execution) ||
    (!liveAppContext(execution.runtimeContext) && execution.runtimeContext.mcp.assignmentSetId !== NO_APP_CONTRACT);
}
