import { afterEach, describe, expect, it, vi } from "vitest";
import plugin, {
  flushPendingSnapshotStopsForTest,
  getPendingSnapshotStopCountForTest,
} from "./plugin.js";

afterEach(async () => {
  await plugin.definition.onShutdown?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("@paperclipai/plugin-azure-foundry deferred post-snapshot stop & multi-project tracking", () => {
  it("schedules a tracked deferred stop instead of throwing into destructive pending_cleanup, avoids duplicate stopLease snapshot triggers, and cancels deferred stop on re-acquire", async () => {
    const statesBySession = new Map<string, "idle" | "running" | "completed">();
    const triggerCounts = new Map<string, number>();
    let statusShould404 = false;
    const stopUrls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = String(url);
        if (urlStr.includes(":stop")) {
          stopUrls.push(urlStr);
          return new Response(null, { status: 204 });
        }
        const sessionId = new URL(urlStr).searchParams.get("agent_session_id") ?? "";
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { op?: string };
        if (parsed.op === "describe") {
          return new Response(
            JSON.stringify({
              ok: true,
              op: "describe",
              result: {
                mode: "paperclip-foundry-runner",
                protocolVersion: 1,
                homeDir: "/home/session",
                hydrated: true,
                arch: "amd64",
                os: "linux",
                uptimeMs: 5,
                computeBackend: "foundry_serverless_microvm",
              },
            }),
            { status: 200 },
          );
        }
        if (parsed.op === "trigger_async_snapshot") {
          triggerCounts.set(sessionId, (triggerCounts.get(sessionId) ?? 0) + 1);
          statesBySession.set(sessionId, "running");
          return new Response(
            JSON.stringify({ ok: true, op: "trigger_async_snapshot", accepted: true }),
            { status: 202 },
          );
        }
        if (parsed.op === "snapshot_status") {
          if (statusShould404) {
            return new Response(JSON.stringify({ error: "session not found" }), { status: 404 });
          }
          const st = statesBySession.get(sessionId) ?? "idle";
          return new Response(
            JSON.stringify({
              ok: true,
              op: "snapshot_status",
              result: st === "idle" ? null : { state: st },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    );

    const config = {
      mode: "computer",
      stopSessionOnTurnEnd: true,
      reuseLease: true,
      projectEndpoint: "http://127.0.0.1:8088/api/projects/test",
      hostedAgentName: "paperclip-foundry-runner",
      authMode: "launcher_token",
      launcherSecret: "sec-1",
      allowLoopbackHttpForTest: true,
      blobSnapshotEnabled: true,
      blobContainerUrl: "http://127.0.0.1:10000/paperclip-home-snapshots",
      timeoutMs: 150,
    };

    // 1. Ordinary release while snapshot stays "running" past inline wait:
    //    MUST NOT throw (which would route to Core's destructive `environmentDestroyLease`!)
    //    and MUST NOT call :stop yet — registers tracked deferred stop!
    const deferredRes = await plugin.definition.onEnvironmentReleaseLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-1",
      providerLeaseId: "pc-agent-busy-1",
      config,
    });
    expect(deferredRes).toBeUndefined();
    expect(stopUrls).toEqual([]);
    expect(triggerCounts.get("pc-agent-busy-1")).toBe(1);
    expect(getPendingSnapshotStopCountForTest()).toBe(1);
    expect(await plugin.definition.onIdleDrain!(new AbortController().signal)).toBe("present");

    // Transition snapshot -> "completed": background waiter stops the session automatically!
    statesBySession.set("pc-agent-busy-1", "completed");
    await flushPendingSnapshotStopsForTest();
    expect(stopUrls).toEqual([
      "http://127.0.0.1:8088/api/projects/test/agents/paperclip-foundry-runner/endpoint/sessions/pc-agent-busy-1:stop?api-version=v1",
    ]);
    expect(getPendingSnapshotStopCountForTest()).toBe(0);
    expect(await plugin.definition.onIdleDrain!(new AbortController().signal)).toBe("none");

    // 2. If a session is re-acquired while a deferred stop is waiting, the deferred stop is cancelled!
    stopUrls.length = 0;
    await plugin.definition.onEnvironmentReleaseLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-1",
      providerLeaseId: "pc-agent-reused",
      config,
    });
    expect(getPendingSnapshotStopCountForTest()).toBe(1);

    await plugin.definition.onEnvironmentAcquireLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-1",
      runId: "run-reused-1",
      agentId: "reused",
      config,
    });
    await flushPendingSnapshotStopsForTest();
    expect(getPendingSnapshotStopCountForTest()).toBe(0);
    expect(stopUrls).toEqual([]);

    // 2b. Explicit resourceDisposition: "stop_and_retain" throws when snapshot exceeds inline wait
    await expect(
      plugin.definition.onEnvironmentReleaseLease!({
        driverKey: "azure-foundry",
        companyId: "comp-1",
        environmentId: "env-1",
        providerLeaseId: "pc-agent-retain-busy",
        resourceDisposition: "stop_and_retain",
        config,
      }),
    ).rejects.toThrow(/stopping retained session/);
    expect(stopUrls).toEqual([]);

    // 3. onEnvironmentStopLease does NOT re-trigger trigger_async_snapshot when already "running",
    //    throws on timeout (for non-destructive stop retry), and stops once "completed"!
    statesBySession.set("pc-agent-stop-retry", "running");
    triggerCounts.set("pc-agent-stop-retry", 0);
    await expect(
      plugin.definition.onEnvironmentStopLease!({
        driverKey: "azure-foundry",
        companyId: "comp-1",
        environmentId: "env-1",
        providerLeaseId: "pc-agent-stop-retry",
        config,
      }),
    ).rejects.toThrow(/deferring stop for retry/);
    expect(triggerCounts.get("pc-agent-stop-retry")).toBe(0);
    expect(stopUrls).toEqual([]);

    statesBySession.set("pc-agent-stop-retry", "completed");
    const stopOk = await plugin.definition.onEnvironmentStopLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-1",
      providerLeaseId: "pc-agent-stop-retry",
      config,
    });
    expect(stopOk).toEqual({ providerLeaseId: "pc-agent-stop-retry", state: "stopped" });
    expect(triggerCounts.get("pc-agent-stop-retry")).toBe(0);
    expect(stopUrls).toHaveLength(1);

    // 4. onEnvironmentStopLease still calls :stop if /invocations returns HTTP 404 (evicted/stopped session)
    statusShould404 = true;
    const evictedReceipt = await plugin.definition.onEnvironmentStopLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-1",
      providerLeaseId: "pc-agent-evicted",
      config,
    });
    expect(evictedReceipt).toEqual({ providerLeaseId: "pc-agent-evicted", state: "stopped" });
    expect(stopUrls).toHaveLength(2);
  });

  it("always queues a snapshot on turn release, scopes tracking keys per project, and awaits an in-flight stopSession before acquire describe", async () => {
    const triggerCounts = new Map<string, number>();
    const statesByProjectSession = new Map<string, "idle" | "running" | "completed">();
    const events: string[] = [];
    let blockNextStop = false;
    const unblockHolder: { fn?: () => void } = {};

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = String(url);
        const parsedUrl = new URL(urlStr);
        const projMatch = /\/api\/projects\/([^/]+)\//.exec(parsedUrl.pathname);
        const proj = projMatch?.[1] ?? "unknown";

        if (urlStr.includes(":stop")) {
          events.push(`stop:start:${proj}`);
          if (blockNextStop) {
            blockNextStop = false;
            await new Promise<void>((resolve) => {
              unblockHolder.fn = resolve;
            });
          }
          events.push(`stop:done:${proj}`);
          return new Response(null, { status: 204 });
        }

        const sessionId = parsedUrl.searchParams.get("agent_session_id") ?? "";
        const key = `${proj}|${sessionId}`;
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { op?: string };

        if (parsed.op === "describe") {
          events.push(`describe:${proj}:${sessionId}`);
          return new Response(
            JSON.stringify({
              ok: true,
              op: "describe",
              result: {
                mode: "paperclip-foundry-runner",
                protocolVersion: 1,
                homeDir: "/home/session",
                hydrated: true,
                arch: "amd64",
                os: "linux",
                uptimeMs: 5,
                computeBackend: "foundry_serverless_microvm",
              },
            }),
            { status: 200 },
          );
        }
        if (parsed.op === "trigger_async_snapshot") {
          triggerCounts.set(key, (triggerCounts.get(key) ?? 0) + 1);
          statesByProjectSession.set(key, "running");
          return new Response(
            JSON.stringify({ ok: true, op: "trigger_async_snapshot", accepted: true }),
            { status: 202 },
          );
        }
        if (parsed.op === "snapshot_status") {
          const st = statesByProjectSession.get(key) ?? "idle";
          return new Response(
            JSON.stringify({
              ok: true,
              op: "snapshot_status",
              result: st === "idle" ? null : { state: st },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    );

    const makeCfg = (proj: string, stopOnTurnEnd = false) => ({
      mode: "computer",
      stopSessionOnTurnEnd: stopOnTurnEnd,
      reuseLease: true,
      projectEndpoint: `http://127.0.0.1:8088/api/projects/${proj}`,
      hostedAgentName: "paperclip-foundry-runner",
      authMode: "launcher_token",
      launcherSecret: "sec-round5",
      allowLoopbackHttpForTest: true,
      blobSnapshotEnabled: true,
      blobContainerUrl: "http://127.0.0.1:10000/paperclip-home-snapshots",
      timeoutMs: 100,
    });

    // 1. Turn 1 releases (snapshot "running"), Turn 2 acquires and releases while snapshot 1 is STILL "running":
    //    Turn 2 MUST call trigger_async_snapshot so Turn 2's mutations are coalesced!
    await plugin.definition.onEnvironmentReleaseLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-a",
      providerLeaseId: "pc-agent-coalesce",
      config: makeCfg("proj-a", false),
    });
    expect(triggerCounts.get("proj-a|pc-agent-coalesce")).toBe(1);

    await plugin.definition.onEnvironmentAcquireLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-a",
      runId: "run-2",
      agentId: "coalesce",
      config: makeCfg("proj-a", false),
    });
    await plugin.definition.onEnvironmentReleaseLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-a",
      providerLeaseId: "pc-agent-coalesce",
      config: makeCfg("proj-a", false),
    });
    expect(triggerCounts.get("proj-a|pc-agent-coalesce")).toBe(2);

    // 2. Multi-project isolation: acquiring pc-agent-shared on proj-b MUST NOT cancel proj-a's deferred stop!
    await plugin.definition.onEnvironmentReleaseLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-a",
      providerLeaseId: "pc-agent-shared",
      config: makeCfg("proj-a", true),
    });
    expect(getPendingSnapshotStopCountForTest()).toBe(1);

    await plugin.definition.onEnvironmentAcquireLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-b",
      runId: "run-b1",
      agentId: "shared",
      config: makeCfg("proj-b", true),
    });
    expect(getPendingSnapshotStopCountForTest()).toBe(1);

    // 3. In-flight stopSession race: when proj-a's deferred stop enters :stop and proj-a re-acquires,
    //    acquire MUST await the in-flight :stop completion BEFORE calling describe!
    blockNextStop = true;
    events.length = 0;
    statesByProjectSession.set("proj-a|pc-agent-shared", "completed");

    while (!events.includes("stop:start:proj-a")) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const acquirePromise = plugin.definition.onEnvironmentAcquireLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-a",
      runId: "run-a2",
      agentId: "shared",
      config: makeCfg("proj-a", true),
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    // describe on proj-a MUST NOT have happened while stop:proj-a is still mid-flight!
    expect(events.filter((e) => e === "describe:proj-a:pc-agent-shared")).toHaveLength(0);

    // Unblock the in-flight :stop -> stop finishes FIRST, THEN acquire calls describe!
    unblockHolder.fn?.();
    await acquirePromise;
    const stopDoneIdx = events.indexOf("stop:done:proj-a");
    const describeIdx = events.indexOf("describe:proj-a:pc-agent-shared");
    expect(stopDoneIdx).toBeGreaterThanOrEqual(0);
    expect(describeIdx).toBeGreaterThan(stopDoneIdx);
  });
});
