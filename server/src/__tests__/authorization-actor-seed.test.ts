import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import {
  AUTHORIZATION_READ_MAX_AGE_MS,
  authorizationReadScope,
  readSeededActorAgent,
  readSeededActorRunPolicy,
  readSeededActorRunRow,
  seedActorAuthorizationContext,
} from "../services/authorization-read-scope.js";

describe("actor authorization seed TTL and response-start cleanup", () => {
  it("expires seeded agent and runPolicy from original readAt without extending TTL", () => {
    const fakeDb = {};
    const actor = { type: "agent", agentId: "agent-1", companyId: "company-1", runId: "run-1" };
    const expiredActor = { type: "agent", agentId: "agent-2", companyId: "company-1", runId: "run-2" };

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-06-01T00:00:00.000Z"));
      const t0 = Date.now();
      vi.advanceTimersByTime(1_500);

      seedActorAuthorizationContext(actor, {
        db: fakeDb,
        agent: {
          id: "agent-1",
          companyId: "company-1",
          role: "engineer",
          status: "running",
          reportsTo: null,
          permissions: {},
          readAt: t0,
        },
        runPolicy: {
          runId: "run-1",
          companyId: "company-1",
          agentId: "agent-1",
          executionPolicy: { trustPreset: LOW_TRUST_REVIEW_PRESET },
          readAt: t0,
        },
      });

      expect(readSeededActorAgent(actor, fakeDb, "agent-1")).toMatchObject({ id: "agent-1" });
      expect(readSeededActorRunPolicy(actor, fakeDb, "run-1", "company-1", "agent-1")).toEqual({
        companyId: "company-1",
        executionPolicy: { trustPreset: LOW_TRUST_REVIEW_PRESET },
      });
      expect(readSeededActorRunRow(actor, fakeDb, "run-1", "company-1", "agent-1")).toEqual({
        companyId: "company-1",
        agentId: "agent-1",
        contextSnapshot: { executionPolicy: { trustPreset: LOW_TRUST_REVIEW_PRESET } },
      });

      vi.advanceTimersByTime(600);
      expect(Date.now() - t0).toBeGreaterThan(AUTHORIZATION_READ_MAX_AGE_MS);
      expect(readSeededActorAgent(actor, fakeDb, "agent-1")).toBeUndefined();
      expect(readSeededActorRunPolicy(actor, fakeDb, "run-1", "company-1", "agent-1")).toBeUndefined();
      expect(readSeededActorRunRow(actor, fakeDb, "run-1", "company-1", "agent-1")).toBeUndefined();

      const staleReadAt = Date.now() - AUTHORIZATION_READ_MAX_AGE_MS - 500;
      seedActorAuthorizationContext(expiredActor, {
        db: fakeDb,
        agent: {
          id: "agent-2",
          companyId: "company-1",
          role: "engineer",
          status: "running",
          reportsTo: null,
          permissions: {},
          readAt: staleReadAt,
        },
        runPolicy: {
          runId: "run-2",
          companyId: "company-1",
          agentId: "agent-2",
          executionPolicy: { trustPreset: LOW_TRUST_REVIEW_PRESET },
          readAt: staleReadAt,
        },
      });
      expect(readSeededActorAgent(expiredActor, fakeDb, "agent-2")).toBeUndefined();
      expect(readSeededActorRunPolicy(expiredActor, fakeDb, "run-2", "company-1", "agent-2")).toBeUndefined();
      expect(readSeededActorRunRow(expiredActor, fakeDb, "run-2", "company-1", "agent-2")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears seeded actor context as soon as response starts before close", async () => {
    const fakeDb = {};
    const app = express();
    app.use((req, res, next) => {
      const actor = { type: "agent", agentId: "agent-1", companyId: "company-1", runId: "run-1" };
      req.actor = actor as Express.Request["actor"];
      seedActorAuthorizationContext(actor, {
        db: fakeDb,
        agent: {
          id: "agent-1",
          companyId: "company-1",
          role: "engineer",
          status: "running",
          reportsTo: null,
          permissions: {},
        },
        runPolicy: {
          runId: "run-1",
          companyId: "company-1",
          agentId: "agent-1",
          executionPolicy: { trustPreset: LOW_TRUST_REVIEW_PRESET },
        },
      }, res);
      next();
    });
    app.use(authorizationReadScope);
    app.all("/stream", (req, res) => {
      const beforeStart = {
        agent: Boolean(readSeededActorAgent(req.actor, fakeDb, "agent-1")),
        runPolicy: Boolean(readSeededActorRunPolicy(req.actor, fakeDb, "run-1", "company-1", "agent-1")),
        runRow: Boolean(readSeededActorRunRow(req.actor, fakeDb, "run-1", "company-1", "agent-1")),
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      const afterWriteHead = {
        agent: readSeededActorAgent(req.actor, fakeDb, "agent-1") === undefined,
        runPolicy: readSeededActorRunPolicy(req.actor, fakeDb, "run-1", "company-1", "agent-1") === undefined,
        runRow: readSeededActorRunRow(req.actor, fakeDb, "run-1", "company-1", "agent-1") === undefined,
      };
      res.end(JSON.stringify({ beforeStart, afterWriteHead }));
    });

    for (const method of ["get", "post"] as const) {
      const res = await request(app)[method]("/stream").expect(200);
      expect(res.body).toEqual({
        beforeStart: { agent: true, runPolicy: true, runRow: true },
        afterWriteHead: { agent: true, runPolicy: true, runRow: true },
      });
    }

    const directActor = { type: "agent", agentId: "agent-3", companyId: "company-1", runId: "run-3" };
    seedActorAuthorizationContext(directActor, {
      db: fakeDb,
      agent: {
        id: "agent-3",
        companyId: "company-1",
        role: "engineer",
        status: "running",
        reportsTo: null,
        permissions: {},
      },
      runPolicy: {
        runId: "run-3",
        companyId: "company-1",
        agentId: "agent-3",
        executionPolicy: null,
      },
    });
    const fakeRes = {
      write: vi.fn(),
      flushHeaders: vi.fn(),
      writeHead: vi.fn(),
      end: vi.fn(),
      once: vi.fn(),
    };
    authorizationReadScope(
      { method: "POST", actor: directActor } as unknown as express.Request,
      fakeRes as unknown as express.Response,
      () => {
        expect(readSeededActorAgent(directActor, fakeDb, "agent-3")).toBeDefined();
        fakeRes.end("done");
        expect(readSeededActorAgent(directActor, fakeDb, "agent-3")).toBeUndefined();
        expect(readSeededActorRunPolicy(directActor, fakeDb, "run-3", "company-1", "agent-3")).toBeUndefined();
        expect(readSeededActorRunRow(directActor, fakeDb, "run-3", "company-1", "agent-3")).toBeUndefined();
      },
    );
  });
});
