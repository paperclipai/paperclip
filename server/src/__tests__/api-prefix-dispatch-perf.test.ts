import { performance } from "node:perf_hooks";
import express, { Router, type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { CompanySkill } from "@paperclipai/shared";
import { createPrefixDispatchRouter } from "../http/prefix-dispatch-router.js";
import { errorHandler } from "../middleware/error-handler.js";
import {
  drainHttpRequestWork,
  idleAdmissionMiddleware,
  trackIdleRequestHandlers,
} from "../middleware/idle-admission.js";
import { createMcpApiDispatch } from "../services/public-mcp/capabilities.js";
import type { McpPrincipal } from "../services/public-mcp/oauth.js";
import {
  currentSkillActor,
  currentSkillRequestLookupCache,
  invalidateSkillRequestCache,
  skillAccessRequestContext,
  skillAccessService,
} from "../services/skill-access.js";
import { idleWorkSnapshot } from "../services/task-admission.js";

function createTestSkill(companyId: string, id: string, slug: string): CompanySkill {
  return {
    id,
    companyId,
    key: `local:${slug}`,
    slug,
    name: slug,
    description: null,
    markdown: "# Skill",
    sourceType: "local_path",
    sourceLocator: null,
    sourceRef: null,
    trustLevel: "markdown_only",
    compatibility: "compatible",
    fileInventory: [],
    metadata: null,
    createdAt: new Date("2025-01-01T00:00:00.000Z"),
    updatedAt: new Date("2025-01-01T00:00:00.000Z"),
  } as unknown as CompanySkill;
}

function buildRealisticApiSet(onVisit: (routerIndex: number) => void) {
  const mounts: Array<{
    path?: string;
    router: Router;
    options?: { scopeMiddlewareToRoutes?: boolean };
  }> = [];

  const addMount = (
    build: (router: Router) => void,
    config?: { path?: string; scopeMiddlewareToRoutes?: boolean },
  ) => {
    const idx = mounts.length;
    const r = Router();
    r.use((_req, _res, next) => {
      onVisit(idx);
      next();
    });
    build(r);
    mounts.push({
      path: config?.path,
      router: r,
      options: config?.scopeMiddlewareToRoutes ? { scopeMiddlewareToRoutes: true } : undefined,
    });
  };

  addMount((r) => {
    r.get("/", (_req, res) => res.json({ status: "ok", baseUrl: _req.baseUrl }));
  }, { path: "/health", scopeMiddlewareToRoutes: true });

  addMount((r) => {
    for (let i = 0; i < 12; i++) {
      r.get(`/openapi/spec-${i}`, (_req, res) => res.json({ spec: i }));
    }
  }, { scopeMiddlewareToRoutes: true });

  addMount((r) => {
    r.get("/issues/:id", (req, _res, next) => {
      if (req.query.headless === "1") {
        _res.json({ source: "headless", id: req.params.id, baseUrl: req.baseUrl });
        return;
      }
      next();
    });
    r.get("/issues/:id/comments", (req, res, next) => {
      if (req.query.headless === "1") {
        res.json({ source: "headless-comments", id: req.params.id, baseUrl: req.baseUrl });
        return;
      }
      next();
    });
    r.post("/issues/:id/comments", (req, res, next) => {
      if (req.query.headless === "1") {
        res.status(201).json({ source: "headless-comment", id: req.params.id });
        return;
      }
      next();
    });
    r.get("/companies/:companyId/issues", (req, res, next) => {
      if (req.query.headless === "1") {
        res.json({ source: "headless-list", companyId: req.params.companyId });
        return;
      }
      next();
    });
    for (let i = 0; i < 12; i++) {
      r.get(`/companies/:companyId/channels/ch-${i}`, (_req, res) => res.json({ ch: i }));
    }
  }, { scopeMiddlewareToRoutes: true });

  addMount((r) => {
    r.get("/", (req, res) => res.json({ companies: [], baseUrl: req.baseUrl }));
    r.get("/issues", (req, res) => res.json({ companyIssues: true, baseUrl: req.baseUrl }));
    r.get("/:companyId", (req, res) => res.json({ companyId: req.params.companyId, baseUrl: req.baseUrl }));
    for (let i = 0; i < 25; i++) {
      r.get(`/:companyId/meta-${i}`, (req, res) => res.json({ companyId: req.params.companyId, i }));
    }
  }, { path: "/companies", scopeMiddlewareToRoutes: true });

  for (let m = 0; m < 40; m++) {
    addMount((r) => {
      for (let k = 0; k < 12; k++) {
        r.get(`/companies/:companyId/mod-${m}/item-${k}`, (req, res) => {
          res.json({ m, k, companyId: req.params.companyId });
        });
      }
    }, { scopeMiddlewareToRoutes: true });
  }

  addMount((r) => {
    r.get("/companies/:companyId/live-runs", (req, res) => {
      res.json({ route: "live-runs", companyId: req.params.companyId, baseUrl: req.baseUrl });
    });
    for (let i = 0; i < 80; i++) {
      r.get(`/agents/:id/sub-${i}`, (req, res) => res.json({ id: req.params.id, i }));
    }
  }, { scopeMiddlewareToRoutes: true });

  for (let m = 0; m < 30; m++) {
    addMount((r) => {
      for (let k = 0; k < 10; k++) {
        r.get(`/resource-${m}/:id/sub-${k}`, (req, res) => {
          res.json({ m, k, id: req.params.id });
        });
      }
    }, { scopeMiddlewareToRoutes: true });
  }

  addMount((r) => {
    r.get("/companies/:companyId/sidebar-badges", (req, res) => {
      res.json({ route: "sidebar-badges", companyId: req.params.companyId, baseUrl: req.baseUrl });
    });
  }, { scopeMiddlewareToRoutes: true });

  addMount((r) => {
    r.param("id", (req, _res, next, id) => {
      if (id === "bad-param") {
        next(new Error("invalid issue param"));
        return;
      }
      req.params.id = id.toLowerCase();
      next();
    });
    r.get("/issues", (req, res) => res.json({ route: "issues-list", baseUrl: req.baseUrl }));
    r.get("/issues/:id", (req, res) => {
      res.json({ source: "issues", id: req.params.id, baseUrl: req.baseUrl });
    });
    r.get("/issues/:id/comments", (req, res) => {
      res.json({ source: "issues-comments", id: req.params.id, baseUrl: req.baseUrl });
    });
    r.post("/issues/:id/comments", (req, res) => {
      res.status(201).json({ source: "issues-comment", id: req.params.id, baseUrl: req.baseUrl });
    });
    r.get("/companies/:companyId/issues", (req, res) => {
      res.json({ source: "issues-company-list", companyId: req.params.companyId, baseUrl: req.baseUrl });
    });
    r.get("/companies/by-prefix/:companyPrefix/inbox/mine", (req, res) => {
      res.json({ route: "by-prefix-inbox", prefix: req.params.companyPrefix, baseUrl: req.baseUrl });
    });
    for (let i = 0; i < 110; i++) {
      r.get(`/issues/:id/action-${i}`, (req, res) => res.json({ id: req.params.id, i }));
    }
  }, { scopeMiddlewareToRoutes: true });

  for (let m = 0; m < 23; m++) {
    addMount((r) => {
      for (let k = 0; k < 10; k++) {
        r.get(`/extra-${m}/:id/op-${k}`, (req, res) => res.json({ m, k, id: req.params.id }));
      }
    }, { scopeMiddlewareToRoutes: true });
  }

  addMount((r) => {
    r.get("/cli-auth/me", (req, res) => {
      res.json({ route: "cli-auth-me", baseUrl: req.baseUrl });
    });
    for (let i = 0; i < 40; i++) {
      r.get(`/access-op-${i}/:token`, (req, res) => res.json({ token: req.params.token, i }));
    }
  }, { scopeMiddlewareToRoutes: true });

  addMount((r) => {
    r.get("/companies/:companyId/dot-invitations", (req, res) => {
      if (req.query.boom === "dot") {
        throw new Error("dot_boom");
      }
      res.json({ route: "dot-invitations", companyId: req.params.companyId });
    });
    r.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
      if (err instanceof Error && err.message === "dot_boom") {
        res.status(422).json({ error: "handled_by_subrouter" });
        return;
      }
      next(err);
    });
  }, { scopeMiddlewareToRoutes: true });

  return mounts;
}

describe("skillAccessRequestContext lazy WeakMap allocation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not instantiate WeakMap caches on GET/HEAD requests unless skill caches are accessed", async () => {
    const originalWeakMap = globalThis.WeakMap;
    let weakMapConstructed = 0;
    const TrackedWeakMap = new Proxy(originalWeakMap, {
      construct(target, args, newTarget) {
        weakMapConstructed++;
        return Reflect.construct(target, args, newTarget);
      },
    });
    vi.stubGlobal("WeakMap", TrackedWeakMap);

    const app = express();
    app.use((req, _res, next) => {
      req.actor = { type: "board", userId: "u-1", source: "session", isInstanceAdmin: false };
      next();
    });
    app.use(skillAccessRequestContext);
    app.get("/api/ping", (_req, res) => {
      res.json({ actorUserId: currentSkillActor()?.userId ?? null });
    });

    await request(app).get("/api/ping").expect(200, { actorUserId: "u-1" });
    await request(app).head("/api/ping").expect(200);
    expect(weakMapConstructed).toBe(0);
  });

  it("stays idempotent across nested mounts with the same actor and caches lazily on skill access", async () => {
    const originalWeakMap = globalThis.WeakMap;
    let weakMapConstructed = 0;
    const TrackedWeakMap = new Proxy(originalWeakMap, {
      construct(target, args, newTarget) {
        weakMapConstructed++;
        return Reflect.construct(target, args, newTarget);
      },
    });
    vi.stubGlobal("WeakMap", TrackedWeakMap);

    const db = {
      select: vi.fn(() => ({
        from: () => ({
          where: async () => [{ id: "src-1", scope: "company", projectIds: null }],
        }),
      })),
    } as unknown as Db;

    const app = express();
    app.use((req, _res, next) => {
      req.actor = { type: "board", userId: "u-2", source: "session", isInstanceAdmin: true };
      next();
    });
    app.use(skillAccessRequestContext);

    const sub = Router();
    sub.use(skillAccessRequestContext);
    sub.get("/companies/:companyId/skills", async (req, res) => {
      const companyId = String(req.params.companyId);
      const cache = currentSkillRequestLookupCache(db, req.actor);
      expect(cache).not.toBeNull();
      expect(cache!.getById(companyId, "skill-1")).toBeUndefined();
      expect(weakMapConstructed).toBe(0);

      const skill = createTestSkill(companyId, "skill-1", "test-skill");
      cache!.setById(companyId, "skill-1", skill);
      expect(cache!.getById(companyId, "skill-1")).toEqual(skill);

      const first = await skillAccessService(db, req.actor).visibleSourceIds(companyId);
      const second = await skillAccessService(db, req.actor).visibleSourceIds(companyId);
      expect(first).toEqual(["src-1"]);
      expect(second).toEqual(["src-1"]);

      invalidateSkillRequestCache(db, companyId);
      expect(cache!.getById(companyId, "skill-1")).toBeUndefined();
      res.json({ ok: true });
    });
    app.use("/api", sub);

    await request(app).get("/api/companies/comp-1/skills").expect(200, { ok: true });
    expect((db.select as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
    expect(weakMapConstructed).toBe(2);
  });
});

describe("createPrefixDispatchRouter parity and idle-admission integration", () => {
  it("matches linear Express Router behavior across params, baseUrl, case, fallthrough, errors, OPTIONS, and 404", async () => {
    const dispatchVisits: number[] = [];
    const mounts = buildRealisticApiSet((idx) => dispatchVisits.push(idx));

    const api = Router();
    const apiDispatch = createPrefixDispatchRouter();
    for (const m of mounts) {
      if (m.path) apiDispatch.use(m.path, m.router, m.options);
      else apiDispatch.use(m.router, m.options);
    }
    api.use(apiDispatch);

    const summary = apiDispatch.inspect();
    expect(summary.totalMounts).toBe(102);
    expect(summary.fallbackMounts).toBe(0);

    const app = express();
    app.use("/api", api);
    app.use("/api", (_req, res) => res.status(404).json({ error: "API route not found" }));
    app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      res.status(500).json({ error: err instanceof Error ? err.message : "err" });
    });

    dispatchVisits.length = 0;
    const issueRes = await request(app).get("/api/issues/ISSUE-42").expect(200);
    expect(issueRes.body).toEqual({ source: "issues", id: "issue-42", baseUrl: "/api" });
    expect(dispatchVisits.length).toBeLessThanOrEqual(2);

    const headlessRes = await request(app).get("/api/issues/ISSUE-42?headless=1").expect(200);
    expect(headlessRes.body).toEqual({ source: "headless", id: "ISSUE-42", baseUrl: "/api" });

    const caseGetRes = await request(app).get("/api/ISSUES/ABC/Comments").expect(200);
    expect(caseGetRes.body).toEqual({ source: "issues-comments", id: "abc", baseUrl: "/api" });

    const casePostRes = await request(app).post("/api/ISSUES/ABC/Comments").expect(201);
    expect(casePostRes.body).toEqual({ source: "issues-comment", id: "abc", baseUrl: "/api" });

    const headlessGetCommentRes = await request(app).get("/api/issues/ABC/comments?headless=1").expect(200);
    expect(headlessGetCommentRes.body).toEqual({ source: "headless-comments", id: "ABC", baseUrl: "/api" });

    const headlessCommentRes = await request(app).post("/api/issues/ABC/comments?headless=1").expect(201);
    expect(headlessCommentRes.body).toEqual({ source: "headless-comment", id: "ABC" });

    const companyIssuesRes = await request(app).get("/api/companies/c-1/issues").expect(200);
    expect(companyIssuesRes.body).toEqual({ source: "issues-company-list", companyId: "c-1", baseUrl: "/api" });

    const headlessCompanyIssuesRes = await request(app).get("/api/companies/c-1/issues?headless=1").expect(200);
    expect(headlessCompanyIssuesRes.body).toEqual({ source: "headless-list", companyId: "c-1" });

    const byPrefixRes = await request(app).get("/api/companies/by-prefix/PAP/inbox/mine").expect(200);
    expect(byPrefixRes.body).toEqual({ route: "by-prefix-inbox", prefix: "PAP", baseUrl: "/api" });

    const companyRootRes = await request(app).get("/api/companies/comp-99").expect(200);
    expect(companyRootRes.body).toEqual({ companyId: "comp-99", baseUrl: "/api/companies" });

    const healthRes = await request(app).get("/api/health").expect(200);
    expect(healthRes.body).toEqual({ status: "ok", baseUrl: "/api/health" });

    const paramErrRes = await request(app).get("/api/issues/bad-param").expect(500);
    expect(paramErrRes.body).toEqual({ error: "invalid issue param" });

    const subErrorRes = await request(app).get("/api/companies/c-1/dot-invitations?boom=dot").expect(422);
    expect(subErrorRes.body).toEqual({ error: "handled_by_subrouter" });

    const optionsRes = await request(app).options("/api/cli-auth/me").expect(200);
    expect(optionsRes.headers.allow).toContain("GET");

    await request(app).options("/api/nonexistent").expect(404);

    dispatchVisits.length = 0;
    await request(app).get("/api/nonexistent").expect(404, { error: "API route not found" });
    expect(dispatchVisits.length).toBe(0);
  });

  it("handles conservative fallback mounts in exact relative order and preserves createMcpApiDispatch", async () => {
    const order: string[] = [];
    const api = Router();
    const apiDispatch = createPrefixDispatchRouter();

    const first = Router();
    first.get("/issues/:id", (_req, _res, next) => {
      order.push("first");
      next();
    });

    const fallbackRouter = Router();
    fallbackRouter.use((_req, _res, next) => {
      order.push("fallback-mw");
      next();
    });
    fallbackRouter.get("/other", (_req, res) => {
      res.json({ ok: true });
    });

    const regexRouter = Router();
    regexRouter.get(/^\/regex-(\d+)$/, (req, res) => {
      res.json({ num: req.params[0] });
    });

    const last = Router();
    last.get("/issues/:id", (req, res) => {
      order.push("last");
      res.json({ id: req.params.id, order });
    });

    apiDispatch.use(first);
    apiDispatch.use(fallbackRouter);
    apiDispatch.use(regexRouter);
    apiDispatch.use(last);
    api.use(apiDispatch);

    expect(apiDispatch.inspect().fallbackMounts).toBe(2);

    const app = express();
    app.use("/api", api);
    app.use(errorHandler);

    const res = await request(app).get("/api/issues/item-1").expect(200);
    expect(res.body).toEqual({ id: "item-1", order: ["first", "fallback-mw", "last"] });

    const regexRes = await request(app).get("/api/regex-77").expect(200);
    expect(regexRes.body).toEqual({ num: "77" });

    const dispatchMcp = createMcpApiDispatch(api, {});
    const principal = { actor: { type: "board", userId: "u-mcp" } } as unknown as McpPrincipal;
    const mcpResult = await dispatchMcp(principal, "GET", "/issues/mcp-1", undefined);
    expect(mcpResult).toMatchObject({ id: "mcp-1" });
  });

  it("wraps route handlers inside prefix-dispatched sub-routers for trackIdleRequestHandlers", async () => {
    let enterHandler!: () => void;
    let releaseHandler!: () => void;
    const entered = new Promise<void>((resolve) => {
      enterHandler = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });

    const api = Router();
    const apiDispatch = createPrefixDispatchRouter();

    const sub = Router();
    sub.get("/issues/:id", async (req, res) => {
      enterHandler();
      await gate;
      res.json({ id: req.params.id });
    });

    const healthSub = Router();
    healthSub.get("/", (_req, res) => res.json({ ok: true }));

    apiDispatch.use("/health", healthSub);
    apiDispatch.use(sub);
    api.use(apiDispatch);

    const app = express();
    app.use(idleAdmissionMiddleware);
    app.use("/api", api);
    trackIdleRequestHandlers(app);

    const beforeActive = idleWorkSnapshot().active;
    const pending = request(app).get("/api/issues/99").then((r) => r);
    await entered;
    expect(idleWorkSnapshot().active).toBeGreaterThan(beforeActive);

    let drained = false;
    const controller = new AbortController();
    const drainPromise = drainHttpRequestWork(app, controller.signal).then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    releaseHandler();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: "99" });
    await drainPromise;
    expect(drained).toBe(true);
    expect(idleWorkSnapshot().active).toBe(beforeActive);
  });
});

describe("prefix dispatch micro-benchmark across 5,000 requests", () => {
  it("cuts visited sub-routers and dispatch latency dramatically vs flat linear Router", () => {
    let linearVisits = 0;
    const linearMounts = buildRealisticApiSet(() => {
      linearVisits++;
    });
    const linearApi = Router();
    for (const m of linearMounts) {
      if (m.path) linearApi.use(m.path, m.router);
      else linearApi.use(m.router);
    }

    let prefixVisits = 0;
    const prefixMounts = buildRealisticApiSet(() => {
      prefixVisits++;
    });
    const prefixApi = Router();
    const apiDispatch = createPrefixDispatchRouter();
    for (const m of prefixMounts) {
      if (m.path) apiDispatch.use(m.path, m.router, m.options);
      else apiDispatch.use(m.router, m.options);
    }
    prefixApi.use(apiDispatch);

    const paths = [
      "/issues/11111111-1111-4111-8111-111111111111",
      "/issues/11111111-1111-4111-8111-111111111111/comments",
      "/companies/22222222-2222-4222-8222-222222222222/live-runs",
      "/companies/22222222-2222-4222-8222-222222222222/sidebar-badges",
      "/cli-auth/me",
    ];

    const runBatch = (router: Router, iterations: number) => {
      let matched = 0;
      const start = performance.now();
      for (let i = 0; i < iterations; i++) {
        const url = paths[i % paths.length]!;
        const req = {
          method: "GET",
          url,
          originalUrl: `/api${url}`,
          baseUrl: "/api",
          path: url,
          query: {},
          headers: {},
        } as unknown as Request;
        const res = {
          statusCode: 200,
          status(this: { statusCode: number }, code: number) {
            this.statusCode = code;
            return this;
          },
          json() {
            matched++;
            return this;
          },
        } as unknown as Response;
        router(req, res, () => {});
      }
      return { elapsedMs: performance.now() - start, matched };
    };

    runBatch(linearApi, 200);
    runBatch(prefixApi, 200);

    linearVisits = 0;
    const linearResult = runBatch(linearApi, 5000);
    const linearAvgVisits = linearVisits / 5000;

    prefixVisits = 0;
    const prefixResult = runBatch(prefixApi, 5000);
    const prefixAvgVisits = prefixVisits / 5000;

    const speedup = linearResult.elapsedMs / Math.max(prefixResult.elapsedMs, 0.001);
    console.info(
      `[prefix-dispatch-bench] linear=${linearResult.elapsedMs.toFixed(2)}ms (avgVisits=${linearAvgVisits.toFixed(1)}) ` +
        `prefix=${prefixResult.elapsedMs.toFixed(2)}ms (avgVisits=${prefixAvgVisits.toFixed(1)}) speedup=${speedup.toFixed(2)}x`,
    );

    expect(linearResult.matched).toBe(5000);
    expect(prefixResult.matched).toBe(5000);
    expect(prefixAvgVisits).toBeLessThan(2);
    expect(linearAvgVisits).toBeGreaterThan(50);
    expect(prefixResult.elapsedMs).toBeLessThan(linearResult.elapsedMs);
  });
});
