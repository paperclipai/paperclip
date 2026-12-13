import { EventEmitter } from "node:events";
import { channel } from "node:diagnostics_channel";
import { databaseQueryDiagnosticsActive, withDatabaseQueryScope } from "@paperclipai/db/query-diagnostics";
import { withDatabaseOperation } from "@paperclipai/db/response-capture";
import type { Response } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../middleware/logger.js";
import {
  activateCloudBootstrapDiagnostics, beginCloudBootstrapPhase, finishCloudBootstrapDiagnostics,
  createCloudBootstrapIdentityQueryScope, initializeCloudBootstrapDiagnostics,
  markCloudBootstrapReady, measureCloudBootstrapPhase, withCloudBootstrapDiagnostics,
} from "./cloud-bootstrap-diagnostics.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function response() {
  return Object.assign(new EventEmitter(), { statusCode: 200, writableFinished: false }) as unknown as Response;
}
function capture() {
  const records: Array<Record<string, any>> = [];
  vi.spyOn(logger, "info").mockImplementation(((record: Record<string, any>) => {
    records.push(record);
  }) as typeof logger.info);
  return records;
}
function enable() {
  vi.stubEnv("PAPERCLIP_CLOUD_BOOTSTRAP_DIAGNOSTICS", "1");
  initializeCloudBootstrapDiagnostics();
}

afterEach(() => { initializeCloudBootstrapDiagnostics({}); vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers(); });

describe("signed bootstrap diagnostics", () => {
  it("does no sampling, logging or listener allocation when off or not verified", async () => {
    const records = capture();
    const samples = vi.spyOn(process, "resourceUsage");
    const res = response();
    for (const enabled of [false, true]) {
      vi.stubEnv("PAPERCLIP_CLOUD_BOOTSTRAP_DIAGNOSTICS", enabled ? "1" : "0");
      const value = await withCloudBootstrapDiagnostics(res, async () => {
        if (!enabled) activateCloudBootstrapDiagnostics();
        return measureCloudBootstrapPhase("identity.read", async () => "same-result");
      });
      expect(value).toBe("same-result");
    }
    expect(records).toEqual([]);
    expect(samples).not.toHaveBeenCalled();
    expect(res.eventNames()).toEqual([]);
  });

  it("keeps concurrent contexts separate and preserves original failures", async () => {
    enable();
    const records = capture();
    const failure = new Error("private fixture error");
    const gate = deferred();
    const first = withCloudBootstrapDiagnostics(response(), async () => {
      activateCloudBootstrapDiagnostics();
      try {
        await measureCloudBootstrapPhase("identity.read", async () => {
          await gate.promise;
          throw failure;
        });
      } finally { finishCloudBootstrapDiagnostics("failed"); }
    });
    await withCloudBootstrapDiagnostics(response(), async () => {
      activateCloudBootstrapDiagnostics();
      await measureCloudBootstrapPhase("owner.user_upsert", async () => 1);
      markCloudBootstrapReady(true);
      finishCloudBootstrapDiagnostics();
    });
    gate.resolve();
    await expect(first).rejects.toBe(failure);
    const completed = records.filter(record => record.state === "completed");
    expect(new Set(completed.map(record => record.diagnosticId)).size).toBe(2);
    expect(completed.map(record => [record.outcome, record.phases.map((phase: any) => phase.name)])).toEqual([
      ["ready", ["owner.user_upsert"]], ["failed", ["identity.read"]],
    ]);
    expect(completed[1]?.phases[0]).toMatchObject({ calls: 1, running: 0, failures: 1 });
    expect(JSON.stringify(records)).not.toContain(failure.message);
  });

  it("retains a collector after disconnect and finishes exactly once on backend completion", async () => {
    enable();
    const records = capture();
    const res = response();
    await withCloudBootstrapDiagnostics(res, async () => {
      activateCloudBootstrapDiagnostics();
      const end = beginCloudBootstrapPhase("identity.transaction_open");
      res.emit("close");
      res.emit("close");
      expect(records.map(record => record.state)).toEqual(["started", "client_disconnected"]);
      expect(records[1]?.phases[0]).toMatchObject({ running: 1 });
      vi.setSystemTime(new Date("2099-01-01T00:00:00Z"));
      end();
      end(true);
      markCloudBootstrapReady(true);
      finishCloudBootstrapDiagnostics();
      finishCloudBootstrapDiagnostics("failed");
      res.emit("finish");
    });
    expect(records.map(record => record.state)).toEqual(["started", "client_disconnected", "completed"]);
    expect(records[2]).toMatchObject({ outcome: "ready", clientDisconnected: true });
    expect(records[2]?.phases[0]).toMatchObject({ running: 0, failures: 0 });
    expect(records[2]?.elapsedMs).toBeGreaterThanOrEqual(records[1]?.elapsedMs);
    expect(records[2]?.elapsedMs).toBeLessThan(1000);
    expect(res.eventNames()).toEqual([]);
  });

  it("bounds collectors and releases slots after normal response finish", () => {
    enable();
    const records = capture();
    const responses = Array.from({ length: 9 }, response);
    for (const res of responses) withCloudBootstrapDiagnostics(res, () => activateCloudBootstrapDiagnostics());
    expect(records).toHaveLength(8);
    expect(responses[8]?.eventNames()).toEqual([]);
    for (const res of responses) res.emit("finish");
    expect(records.filter(record => record.state === "completed")).toHaveLength(8);
    withCloudBootstrapDiagnostics(response(), () => {
      activateCloudBootstrapDiagnostics();
      finishCloudBootstrapDiagnostics();
    });
    expect(records.filter(record => record.state === "completed")).toHaveLength(9);
  });

  it("cannot fail bootstrap when resource snapshots or logging fail", async () => {
    enable();
    vi.spyOn(process, "resourceUsage").mockImplementation(() => { throw new Error("unavailable"); });
    vi.spyOn(logger, "info").mockImplementation(() => { throw new Error("log unavailable"); });
    const res = response();
    const result = await withCloudBootstrapDiagnostics(res, async () => {
      activateCloudBootstrapDiagnostics();
      const result = await measureCloudBootstrapPhase("identity.read", async () => 42);
      finishCloudBootstrapDiagnostics("ready");
      return result;
    });
    expect(result).toBe(42);
    expect(res.eventNames()).toEqual([]);
    expect(databaseQueryDiagnosticsActive()).toBe(false);
  });

  it("correlates same-pool worker queries with bootstrap and emits only allowed labels", async () => {
    enable();
    const records = capture();
    const lifecycle = channel("paperclip.postgres.query.v1");
    const pool = {};
    function query() {
      const query = { strings: ["select 'private-fixture-value'"], args: ["private-parameter"] };
      lifecycle.publish({ query, state: "queued", pool });
      lifecycle.publish({ query, state: "executing", pool });
      lifecycle.publish({ query, state: "resolved" });
    }
    await withCloudBootstrapDiagnostics(response(), async () => {
      activateCloudBootstrapDiagnostics();
      await measureCloudBootstrapPhase("owner.company_insert", () => ({
        then(resolve: (value: number) => unknown) { query(); return Promise.resolve(resolve(1)); },
      } as PromiseLike<number>));
      withDatabaseOperation("delivery.run-evidence-migration", query);
      withDatabaseQueryScope({ operation: "private-worker-label" }, query);
      finishCloudBootstrapDiagnostics("ready");
    });
    const database = records.find(record => record.event === "cloud.bootstrap.database.v1");
    expect(database?.queries).toMatchObject([
      { source: "bootstrap", phase: "owner.company_insert", statement: "select", pool: 1 },
      { source: "background", worker: "delivery.run-evidence-migration", statement: "select", pool: 1 },
      { source: "unattributed", statement: "select", pool: 1 },
    ]);
    expect(JSON.stringify(records)).not.toContain("private-");
    expect(databaseQueryDiagnosticsActive()).toBe(false);
  });

  it("retains a running worker label before any collector exists", async () => {
    enable();
    const records = capture();
    const gate = deferred();
    const worker = withDatabaseOperation("delivery.run-evidence-migration", async () => {
      await gate.promise;
      const query = { strings: ["select 1"] };
      const lifecycle = channel("paperclip.postgres.query.v1");
      lifecycle.publish({ query, state: "queued" });
      lifecycle.publish({ query, state: "resolved" });
    });
    expect(databaseQueryDiagnosticsActive()).toBe(false);
    expect(records).toEqual([]);
    await withCloudBootstrapDiagnostics(response(), async () => {
      activateCloudBootstrapDiagnostics();
      gate.resolve();
      await worker;
      finishCloudBootstrapDiagnostics("ready");
    });
    expect(records.find(record => record.event === "cloud.bootstrap.database.v1")?.queries).toMatchObject([
      { source: "background", worker: "delivery.run-evidence-migration" },
    ]);
  });

  it("freezes opening labels and gives commit or rollback its settlement scope", async () => {
    enable();
    const records = capture();
    const lifecycle = channel("paperclip.postgres.query.v1");
    for (const verb of ["commit", "rollback"]) await withCloudBootstrapDiagnostics(response(), async () => {
      activateCloudBootstrapDiagnostics();
      const transaction = createCloudBootstrapIdentityQueryScope();
      await transaction.run(async () => {
        for (const text of ["begin", verb]) {
          if (text !== "begin") transaction.settling();
          await Promise.resolve();
          const query = { strings: [text] };
          lifecycle.publish({ query, state: "queued" });
          lifecycle.publish({ query, state: "resolved" });
        }
      });
      finishCloudBootstrapDiagnostics("ready");
    });
    const pages = records.filter(record => record.event === "cloud.bootstrap.database.v1");
    expect(pages.map(page => page.queries.map((query: any) => [query.statement, query.phase]))).toEqual([
      [["begin", "identity.transaction_open"], ["commit", "identity.transaction_settle"]],
      [["begin", "identity.transaction_open"], ["rollback", "identity.transaction_settle"]],
    ]);
  });
});
