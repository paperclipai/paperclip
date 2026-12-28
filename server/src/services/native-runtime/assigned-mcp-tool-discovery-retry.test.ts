import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolGatewayHttpError } from "../tool-gateway.js";
import { listInitialAssignedCatalog } from "./assigned-mcp-tool-discovery-retry.js";

afterEach(() => { vi.useRealTimers(); });

describe("assigned MCP initial discovery retry budget", () => {
  it("aborts an admitted retry when the remaining discovery budget expires", async () => {
    vi.useFakeTimers();
    const busy = new ToolGatewayHttpError(503, "busy", "tool_discovery_busy");
    let calls = 0;
    let retrySignal: AbortSignal | undefined;
    const pending = listInitialAssignedCatalog({
      listTools: (signal) => {
        calls += 1;
        if (calls === 1) return Promise.reject(busy);
        retrySignal = signal;
        return new Promise<never>(() => undefined);
      },
    });
    void pending.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(retrySignal?.aborted).toBe(true);
    await expect(pending).rejects.toBe(busy);
    expect(calls).toBeGreaterThan(1);
  });
});
