import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { createMcodeAcpExecutor, mcodeAcpUnavailableReason } from "./acp.js";

const executeMcodeAcp = createMcodeAcpExecutor();

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const unavailableReason = await mcodeAcpUnavailableReason(ctx);
  if (unavailableReason) {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: "adapter_engine_unavailable",
      errorMessage: unavailableReason,
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      },
    };
  }
  return executeMcodeAcp(ctx);
}
