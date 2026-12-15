// test-budget:allow-standalone-db: Isolates the 90s real-clock quiet-window soak (~117s) from maintenance-server-routes.test.ts so serialized CI shards run it in parallel under the 180s per-file budget.
import { createDb } from "@paperclipai/db";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { beforeAll } from "vitest";
import { prepareMaintenanceRuntime } from "./helpers/maintenance/runtime-build.js";
import { startMaintenanceServer } from "./helpers/maintenance/server-harness.js";
import {
  describeMaintenanceDatabase,
  maintenanceTest,
  receipt,
  settleClock,
} from "./helpers/maintenance/routes-test-harness.js";

describeMaintenanceDatabase("assembled maintenance server production wiring (quiet empty)", () => {
  beforeAll(async () => {
    await prepareMaintenanceRuntime();
  }, 150_000);

  maintenanceTest("keeps enabled empty quiet for 90 real seconds and two qualified hourly windows", { timeout: 240_000 }, async ({ databaseUrl, expect }) => {
    const fixture = createDb(databaseUrl, { maxConnections: 1 });
    const server = await startMaintenanceServer(databaseUrl, { clock: true });
    try {
      await settleClock(server); await server.freeze();
      const before = await server.snapshot(), queryCount = server.proxy.queries.length, frames = server.proxy.frames, transport = server.proxy.transport;
      expect(before.startup.phase).toBe("ready"); expect(before.idle.active).toBe(0);
      await server.realtime();
      const wallStart = performance.now();
      for (let remaining = 90_000; remaining > 0; remaining = 90_000 - (performance.now() - wallStart)) {
        await delay(Math.ceil(remaining));
      }
      const wallElapsedMs = performance.now() - wallStart;
      await server.freeze();
      const real = await server.settled(100);
      expect(wallElapsedMs).toBeGreaterThanOrEqual(90_000);
      expect(real.now - before.now).toBeGreaterThanOrEqual(89_000);
      expect(real.idle.active).toBe(0);
      expect(server.proxy.queries.length).toBe(queryCount);
      expect(real.outgoingHttpRequests).toBe(before.outgoingHttpRequests);
      expect(real.network.nonDatabaseConnections).toBe(before.network.nonDatabaseConnections);
      expect(real.network.nonDatabaseBytesWritten).toBe(before.network.nonDatabaseBytesWritten);
      const realFrames = server.proxy.frames, realTransport = server.proxy.transport;
      expect(realTransport.connectionsOpened).toBeGreaterThan(0);
      expect(realTransport.connectionsOpened).toBe(transport.connectionsOpened);
      expect(realTransport.connectionsClosed).toBe(realTransport.connectionsOpened);
      expect({ ...realFrames, Terminate: frames.Terminate }).toEqual(frames);
      expect(realTransport.frontendBytes - transport.frontendBytes).toBe((realFrames.Terminate - frames.Terminate) * 5);
      expect(realTransport.backendBytes).toBe(transport.backendBytes);
      for (let step = 0; step < 240; step++) { await server.advance(30_000); await server.settled(10); }
      const after = await server.snapshot();
      expect(after.now - real.now).toBe(2 * 60 * 60_000);
      expect(after.idle.active).toBe(0);
      expect(server.proxy.queries.length).toBe(queryCount);
      expect(after.outgoingHttpRequests).toBe(before.outgoingHttpRequests);
      expect(after.network.nonDatabaseConnections).toBe(before.network.nonDatabaseConnections);
      expect(after.network.nonDatabaseBytesWritten).toBe(before.network.nonDatabaseBytesWritten);
      expect(server.proxy.errors).toEqual([]);
      expect(server.proxy.transport).toEqual(realTransport);
      await writeFile(path.join(server.directory, "enabled-quiet-measurement.json"), JSON.stringify({ phase: "enabled-quiet", state: "empty",
        wallElapsedMs, realClockElapsedMs: real.now - before.now, qualifiedClockMs: after.now - real.now, stepMs: 30_000, ioSettledBetweenSteps: true,
        measuredQueries: 0, startupQueries: queryCount, startup: receipt(server.proxy.queries), before, real, after,
        frames: { before: frames, real: realFrames, after: server.proxy.frames }, transport: { before: transport, real: realTransport, after: server.proxy.transport },
        boundary: "actual startServer, real elapsed 90s plus qualified child clock; pool connection housekeeping reported separately; no active provider/native work, Cloud enrollment, installed plugins, telemetry exporter, announcements or database backup; no host or database suspension claim",
      }, null, 2));
    } finally { await server.stop(); await fixture.$client.end(); }
  });
});
