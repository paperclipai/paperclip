import { afterEach, expect, it } from "vitest";
import { startRunnerToolBridge, type RunnerToolBridge } from "../drivers/runner-tool-bridge.js";
import { setTaskMonitorInputSchema } from "./set-task-monitor.js";

const bridges: RunnerToolBridge[] = [];
afterEach(async () => { await Promise.all(bridges.splice(0).map(bridge => bridge.close())); });

async function call(bridge: RunnerToolBridge, id: number, args: Record<string, unknown>) {
  const response = await fetch(bridge.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${bridge.secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "set_task_monitor", arguments: args } }),
  });
  return (await response.json() as { result: { isError?: boolean } }).result;
}

const monitor = { nextCheckAt: "2030-01-01T12:00:00Z", notes: "Check the PR." };

it("accepts a monitor call that names the pull requests it waits on", async () => {
  const calls: unknown[] = [];
  const bridge = await startRunnerToolBridge({
    preserveToolNames: true,
    tools: [{ name: "set_task_monitor", inputSchema: setTaskMonitorInputSchema as unknown as Record<string, unknown> }],
    handler: async request => { calls.push(request.arguments); return { ok: true }; },
  });
  bridges.push(bridge);
  const targets = [{ forge: "github", repo: "acme/app", pr: 7 }, { forge: "gitlab", repo: "group/sub/app", pr: 9 }];

  expect((await call(bridge, 1, { idempotencyKey: "pr", monitor: { ...monitor, targets } })).isError).not.toBe(true);
  expect((await call(bridge, 2, {
    idempotencyKey: "host", monitor: { ...monitor, targets: [{ ...targets[0], baseUrl: "http://169.254.169.254" }] },
  })).isError).toBe(true);
  expect((await call(bridge, 3, {
    idempotencyKey: "path", monitor: { ...monitor, targets: [{ forge: "github", repo: "acme/../admin?x=1", pr: 7 }] },
  })).isError).toBe(true);
  expect((await call(bridge, 4, {
    idempotencyKey: "many", monitor: { ...monitor, targets: Array.from({ length: 21 }, (_, i) => ({ ...targets[0], pr: i + 1 })) },
  })).isError).toBe(true);
  expect(calls).toEqual([{ idempotencyKey: "pr", monitor: { ...monitor, targets } }]);
});
