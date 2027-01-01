import { describe, expect, it } from "vitest";
import {
  resolveProcessDatabasePoolBudget,
  resolveProcessDatabasePoolMax,
} from "./pool-budget.js";

describe("resolveProcessDatabasePoolMax", () => {
  describe("single-process backwards compatibility (N=1)", () => {
    it("returns undefined when no pool env vars are set", () => {
      expect(resolveProcessDatabasePoolMax({})).toBeUndefined();
      expect(resolveProcessDatabasePoolMax({
        DATABASE_POOL_MAX: "",
        PAPERCLIP_PROCESS_ROLE: "",
        PAPERCLIP_WORKER_COUNT: "",
        PAPERCLIP_WEB_COUNT: "",
        PAPERCLIP_CONTAINER_DB_POOL_MAX: "",
        PAPERCLIP_PROCESS_DB_POOL_MAX: "",
      })).toBeUndefined();
    });

    it("returns DATABASE_POOL_MAX unchanged when role=all and workerCount=1", () => {
      expect(resolveProcessDatabasePoolMax({ DATABASE_POOL_MAX: "500" })).toBe(500);
      expect(resolveProcessDatabasePoolMax({
        DATABASE_POOL_MAX: "25",
        PAPERCLIP_PROCESS_ROLE: "all",
        PAPERCLIP_WORKER_COUNT: "1",
      })).toBe(25);
    });

    it("returns undefined in multi-process mode when neither container nor database pool max is set", () => {
      expect(resolveProcessDatabasePoolMax({
        PAPERCLIP_PROCESS_ROLE: "worker",
        PAPERCLIP_WORKER_COUNT: "6",
      })).toBeUndefined();
      expect(resolveProcessDatabasePoolMax({
        PAPERCLIP_PROCESS_ROLE: "web",
        PAPERCLIP_WORKER_COUNT: "6",
      })).toBeUndefined();
    });

    it("honors PAPERCLIP_CONTAINER_DB_POOL_MAX over DATABASE_POOL_MAX for single-process all role", () => {
      expect(resolveProcessDatabasePoolMax({
        DATABASE_POOL_MAX: "500",
        PAPERCLIP_CONTAINER_DB_POOL_MAX: "120",
      })).toBe(120);
      expect(resolveProcessDatabasePoolMax({
        PAPERCLIP_CONTAINER_DB_POOL_MAX: "80",
      })).toBe(80);
    });
  });

  describe("multi-process container budget division", () => {
    it("splits 1 web + 1 worker (20% web, 80% worker) without exceeding container cap", () => {
      const base = { DATABASE_POOL_MAX: "500", PAPERCLIP_WEB_COUNT: "1", PAPERCLIP_WORKER_COUNT: "1" };
      const web = resolveProcessDatabasePoolMax({ ...base, PAPERCLIP_PROCESS_ROLE: "web" })!;
      const worker = resolveProcessDatabasePoolMax({ ...base, PAPERCLIP_PROCESS_ROLE: "worker" })!;

      expect(web).toBe(100);
      expect(worker).toBe(400);
      expect(web + worker).toBeLessThanOrEqual(500);
    });

    it("splits 1 web + 6 workers on staging DATABASE_POOL_MAX=500 so aggregate stays <= 500", () => {
      const base = { DATABASE_POOL_MAX: "500", PAPERCLIP_WEB_COUNT: "1", PAPERCLIP_WORKER_COUNT: "6" };
      const web = resolveProcessDatabasePoolMax({ ...base, PAPERCLIP_PROCESS_ROLE: "web" })!;
      const worker = resolveProcessDatabasePoolMax({ ...base, PAPERCLIP_PROCESS_ROLE: "worker" })!;

      expect(web).toBe(100);
      expect(worker).toBe(66);
      expect(1 * web + 6 * worker).toBe(496);
      expect(1 * web + 6 * worker).toBeLessThanOrEqual(500);
    });

    it("splits 2 web + 8 workers evenly across web and worker pools without exceeding container cap", () => {
      const base = { DATABASE_POOL_MAX: "500", PAPERCLIP_WEB_COUNT: "2", PAPERCLIP_WORKER_COUNT: "8" };
      const web = resolveProcessDatabasePoolMax({ ...base, PAPERCLIP_PROCESS_ROLE: "web" })!;
      const worker = resolveProcessDatabasePoolMax({ ...base, PAPERCLIP_PROCESS_ROLE: "worker" })!;

      expect(web).toBe(50);
      expect(worker).toBe(50);
      expect(2 * web + 8 * worker).toBe(500);
      expect(2 * web + 8 * worker).toBeLessThanOrEqual(500);
    });

    it("prefers PAPERCLIP_CONTAINER_DB_POOL_MAX over DATABASE_POOL_MAX when dividing", () => {
      const base = {
        DATABASE_POOL_MAX: "500",
        PAPERCLIP_CONTAINER_DB_POOL_MAX: "100",
        PAPERCLIP_WEB_COUNT: "1",
        PAPERCLIP_WORKER_COUNT: "4",
      };
      const web = resolveProcessDatabasePoolMax({ ...base, PAPERCLIP_PROCESS_ROLE: "web" })!;
      const worker = resolveProcessDatabasePoolMax({ ...base, PAPERCLIP_PROCESS_ROLE: "worker" })!;

      expect(web).toBe(20);
      expect(worker).toBe(20);
      expect(web + 4 * worker).toBe(100);
    });

    it("divides container budget evenly when role=all and workerCount > 1", () => {
      expect(resolveProcessDatabasePoolMax({
        DATABASE_POOL_MAX: "100",
        PAPERCLIP_PROCESS_ROLE: "all",
        PAPERCLIP_WORKER_COUNT: "4",
      })).toBe(25);
      expect(resolveProcessDatabasePoolMax({
        DATABASE_POOL_MAX: "100",
        PAPERCLIP_WORKER_COUNT: "6",
      })).toBe(16);
    });

    it("accepts case-insensitive trimmed role values", () => {
      expect(resolveProcessDatabasePoolMax({
        DATABASE_POOL_MAX: "100",
        PAPERCLIP_PROCESS_ROLE: " WEB ",
        PAPERCLIP_WORKER_COUNT: "4",
      })).toBe(20);
      expect(resolveProcessDatabasePoolMax({
        DATABASE_POOL_MAX: "100",
        PAPERCLIP_PROCESS_ROLE: " Worker ",
        PAPERCLIP_WORKER_COUNT: "4",
      })).toBe(20);
    });
  });

  describe("explicit per-process override", () => {
    it("always honors PAPERCLIP_PROCESS_DB_POOL_MAX regardless of role or container cap", () => {
      expect(resolveProcessDatabasePoolMax({
        DATABASE_POOL_MAX: "500",
        PAPERCLIP_CONTAINER_DB_POOL_MAX: "200",
        PAPERCLIP_PROCESS_DB_POOL_MAX: "37",
        PAPERCLIP_PROCESS_ROLE: "worker",
        PAPERCLIP_WORKER_COUNT: "6",
      })).toBe(37);
      expect(resolveProcessDatabasePoolMax({
        PAPERCLIP_PROCESS_DB_POOL_MAX: "12",
        PAPERCLIP_PROCESS_ROLE: "web",
        PAPERCLIP_WEB_COUNT: "2",
        PAPERCLIP_WORKER_COUNT: "8",
      })).toBe(12);
      expect(resolveProcessDatabasePoolMax({
        PAPERCLIP_PROCESS_DB_POOL_MAX: "7",
      })).toBe(7);
    });
  });

  describe("tiny container caps and boundary invariants", () => {
    it("reserves minimum 2 for web when affordable and never exceeds container cap when cap >= process count", () => {
      const topologies = [
        { webCount: 1, workerCount: 1 },
        { webCount: 1, workerCount: 6 },
        { webCount: 2, workerCount: 4 },
        { webCount: 2, workerCount: 8 },
        { webCount: 3, workerCount: 1 },
      ];
      for (const { webCount, workerCount } of topologies) {
        const totalProcs = webCount + workerCount;
        for (const cap of [totalProcs, totalProcs + 1, totalProcs + 2, totalProcs * 2, 20, 50, 100, 500]) {
          const base = {
            PAPERCLIP_CONTAINER_DB_POOL_MAX: String(cap),
            PAPERCLIP_WEB_COUNT: String(webCount),
            PAPERCLIP_WORKER_COUNT: String(workerCount),
          };
          const web = resolveProcessDatabasePoolMax({ ...base, PAPERCLIP_PROCESS_ROLE: "web" })!;
          const worker = resolveProcessDatabasePoolMax({ ...base, PAPERCLIP_PROCESS_ROLE: "worker" })!;

          expect(web).toBeGreaterThanOrEqual(1);
          expect(worker).toBeGreaterThanOrEqual(1);
          expect(webCount * web + workerCount * worker).toBeLessThanOrEqual(cap);
          if (2 * webCount + workerCount <= cap) {
            expect(web).toBeGreaterThanOrEqual(2);
          }
        }
      }
    });

    it("enforces a floor of 1 connection per process when container cap is smaller than total process count", () => {
      const base = {
        PAPERCLIP_CONTAINER_DB_POOL_MAX: "4",
        PAPERCLIP_WEB_COUNT: "1",
        PAPERCLIP_WORKER_COUNT: "6",
      };
      expect(resolveProcessDatabasePoolMax({ ...base, PAPERCLIP_PROCESS_ROLE: "web" })).toBe(1);
      expect(resolveProcessDatabasePoolMax({ ...base, PAPERCLIP_PROCESS_ROLE: "worker" })).toBe(1);
      expect(resolveProcessDatabasePoolMax({
        PAPERCLIP_CONTAINER_DB_POOL_MAX: "1",
        PAPERCLIP_PROCESS_ROLE: "web",
        PAPERCLIP_WEB_COUNT: "2",
        PAPERCLIP_WORKER_COUNT: "4",
      })).toBe(1);
      expect(resolveProcessDatabasePoolMax({
        PAPERCLIP_CONTAINER_DB_POOL_MAX: "2",
        PAPERCLIP_PROCESS_ROLE: "all",
        PAPERCLIP_WORKER_COUNT: "6",
      })).toBe(1);
    });
  });

  describe("invalid environment values", () => {
    it("rejects malformed role, counts, and pool sizes instead of silently falling back", () => {
      expect(() => resolveProcessDatabasePoolMax({ PAPERCLIP_PROCESS_ROLE: "api" }))
        .toThrow(/PAPERCLIP_PROCESS_ROLE/);
      expect(() => resolveProcessDatabasePoolMax({ PAPERCLIP_WORKER_COUNT: "0" }))
        .toThrow(/PAPERCLIP_WORKER_COUNT/);
      expect(() => resolveProcessDatabasePoolMax({ PAPERCLIP_WORKER_COUNT: "-2" }))
        .toThrow(/PAPERCLIP_WORKER_COUNT/);
      expect(() => resolveProcessDatabasePoolMax({ PAPERCLIP_WORKER_COUNT: "1.5" }))
        .toThrow(/PAPERCLIP_WORKER_COUNT/);
      expect(() => resolveProcessDatabasePoolMax({ PAPERCLIP_WEB_COUNT: "0" }))
        .toThrow(/PAPERCLIP_WEB_COUNT/);
      expect(() => resolveProcessDatabasePoolMax({ PAPERCLIP_WEB_COUNT: "two" }))
        .toThrow(/PAPERCLIP_WEB_COUNT/);
      expect(() => resolveProcessDatabasePoolMax({ PAPERCLIP_CONTAINER_DB_POOL_MAX: "0" }))
        .toThrow(/PAPERCLIP_CONTAINER_DB_POOL_MAX/);
      expect(() => resolveProcessDatabasePoolMax({ PAPERCLIP_CONTAINER_DB_POOL_MAX: "-10" }))
        .toThrow(/PAPERCLIP_CONTAINER_DB_POOL_MAX/);
      expect(() => resolveProcessDatabasePoolMax({ PAPERCLIP_PROCESS_DB_POOL_MAX: "0" }))
        .toThrow(/PAPERCLIP_PROCESS_DB_POOL_MAX/);
      expect(() => resolveProcessDatabasePoolMax({ PAPERCLIP_PROCESS_DB_POOL_MAX: "NaN" }))
        .toThrow(/PAPERCLIP_PROCESS_DB_POOL_MAX/);
      expect(() => resolveProcessDatabasePoolMax({ DATABASE_POOL_MAX: "0" }))
        .toThrow(/DATABASE_POOL_MAX/);
      expect(() => resolveProcessDatabasePoolMax({ DATABASE_POOL_MAX: "-3" }))
        .toThrow(/DATABASE_POOL_MAX/);
    });
  });

  describe("resolveProcessDatabasePoolBudget diagnostics", () => {
    it("exposes role, counts, multiProcess flag, and resolution source", () => {
      expect(resolveProcessDatabasePoolBudget({})).toEqual({
        role: "all",
        webCount: 1,
        workerCount: 1,
        multiProcess: false,
        containerPoolMax: undefined,
        processPoolMaxOverride: undefined,
        resolvedMaxConnections: undefined,
        source: "driver_default",
      });

      expect(resolveProcessDatabasePoolBudget({
        DATABASE_POOL_MAX: "500",
        PAPERCLIP_PROCESS_ROLE: "worker",
        PAPERCLIP_WORKER_COUNT: "6",
      })).toEqual({
        role: "worker",
        webCount: 1,
        workerCount: 6,
        multiProcess: true,
        containerPoolMax: 500,
        processPoolMaxOverride: undefined,
        resolvedMaxConnections: 66,
        source: "container_split",
      });

      expect(resolveProcessDatabasePoolBudget({
        DATABASE_POOL_MAX: "500",
        PAPERCLIP_PROCESS_DB_POOL_MAX: "24",
        PAPERCLIP_PROCESS_ROLE: "worker",
        PAPERCLIP_WORKER_COUNT: "6",
      })).toEqual({
        role: "worker",
        webCount: 1,
        workerCount: 6,
        multiProcess: true,
        containerPoolMax: 500,
        processPoolMaxOverride: 24,
        resolvedMaxConnections: 24,
        source: "process_override",
      });
    });
  });
});
