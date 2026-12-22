import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express, { Router, type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { issues, type Db } from "@paperclipai/db";
import { installDatabaseWorkSignals } from "@paperclipai/db/work-signals";
import type { CompanySkill } from "@paperclipai/shared";
import { createApp } from "../app.js";
import { createPrefixDispatchRouter, type PrefixDispatchRouter } from "../http/prefix-dispatch-router.js";
import type { StorageService } from "../storage/types.js";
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
    vi.unstubAllGlobals();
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
    expect(weakMapConstructed).toBeGreaterThanOrEqual(2);
  });
});

describe("createPrefixDispatchRouter parity and idle-admission integration", () => {
  it("matches linear Express Router behavior across params, baseUrl, case, fallthrough, errors, OPTIONS, and 404", async () => {
    const dispatchVisits: number[] = [];
    const mounts = buildRealisticApiSet((idx) => dispatchVisits.push(idx));

    const api = Router();
    const apiDispatch = createPrefixDispatchRouter({ deepSplitPrefixes: ["companies", "issues"] });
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
    const apiDispatch = createPrefixDispatchRouter({ deepSplitPrefixes: ["companies", "issues"] });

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
    const apiDispatch = createPrefixDispatchRouter({ deepSplitPrefixes: ["companies", "issues"] });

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

  it("indexes path-scoped router.use and nested routers while respecting default unscoped middleware fallback", async () => {
    const visits: string[] = [];
    const dispatch = createPrefixDispatchRouter({ deepSplitPrefixes: ["companies", "issues"] });

    const scopedMwRouter = Router();
    scopedMwRouter.use("/companies/:companyId/budgets", (_req, _res, next) => {
      visits.push("budgets-mw");
      next();
    });
    scopedMwRouter.get("/companies/:companyId/budgets", (req, res) => {
      visits.push("budgets-route");
      res.json({ companyId: req.params.companyId });
    });

    const nestedChild = Router();
    nestedChild.use("/sub", (_req, _res, next) => {
      visits.push("nested-sub-mw");
      next();
    });
    nestedChild.get("/sub/items", (_req, res) => {
      visits.push("nested-items");
      res.json({ items: [] });
    });
    const nestedParent = Router();
    nestedParent.use("/nested", nestedChild);

    const unscopedDefault = Router();
    unscopedDefault.use((_req, _res, next) => {
      visits.push("unscoped-default-mw");
      next();
    });
    unscopedDefault.get("/other", (_req, res) => res.json({ other: true }));

    const unscopedScoped = Router();
    unscopedScoped.use((_req, _res, next) => {
      visits.push("unscoped-scoped-mw");
      next();
    });
    unscopedScoped.get("/health", (_req, res) => res.json({ ok: true }));

    dispatch.use(unscopedDefault);
    dispatch.use(scopedMwRouter);
    dispatch.use(nestedParent);
    dispatch.use(unscopedScoped, { scopeMiddlewareToRoutes: true });

    expect(dispatch.inspect()).toEqual({
      totalMounts: 4,
      indexedMounts: 3,
      fallbackMounts: 1,
      bucketCount: 3,
    });

    const app = express();
    app.use("/api", dispatch);

    await request(app).get("/api/companies/c-1/budgets").expect(200, { companyId: "c-1" });
    expect(visits).toEqual(["unscoped-default-mw", "budgets-mw", "budgets-route"]);

    visits.length = 0;
    await request(app).get("/api/nested/sub/items").expect(200, { items: [] });
    expect(visits).toEqual(["unscoped-default-mw", "nested-sub-mw", "nested-items"]);
  });

  it("applies custom deepSplitPrefixes without hardcoding domain route names", async () => {
    const visits: string[] = [];
    const dispatch = createPrefixDispatchRouter({ deepSplitPrefixes: [" tenants "] });

    const tenantsReports = Router();
    tenantsReports.use((_req, _res, next) => {
      visits.push("tenants-reports");
      next();
    });
    tenantsReports.get("/tenants/:tenantId/reports", (req, res) => {
      res.json({ tenantId: req.params.tenantId });
    });

    const tenantsSettings = Router();
    tenantsSettings.use((_req, _res, next) => {
      visits.push("tenants-settings");
      next();
    });
    tenantsSettings.get("/tenants/:tenantId/settings", (req, res) => {
      res.json({ tenantId: req.params.tenantId });
    });

    const companiesA = Router();
    companiesA.use((_req, _res, next) => {
      visits.push("companies-alpha");
      next();
    });
    companiesA.get("/companies/:companyId/alpha", (req, res) => {
      res.json({ companyId: req.params.companyId });
    });

    const companiesB = Router();
    companiesB.use((_req, _res, next) => {
      visits.push("companies-beta");
      next();
    });
    companiesB.get("/companies/:companyId/beta", (req, res) => {
      res.json({ companyId: req.params.companyId });
    });

    dispatch.use(tenantsReports, { scopeMiddlewareToRoutes: true });
    dispatch.use(tenantsSettings, { scopeMiddlewareToRoutes: true });
    dispatch.use(companiesA, { scopeMiddlewareToRoutes: true });
    dispatch.use(companiesB, { scopeMiddlewareToRoutes: true });

    const app = express();
    app.use("/api", dispatch);

    await request(app).get("/api/tenants/t-1/reports").expect(200, { tenantId: "t-1" });
    expect(visits).toEqual(["tenants-reports"]);

    visits.length = 0;
    await request(app).get("/api/companies/c-1/beta").expect(200, { companyId: "c-1" });
    expect(visits).toEqual(["companies-alpha", "companies-beta"]);
  });

  it("skips intermediate candidates when a top-level error handler recovers via next()", async () => {
    const calls: string[] = [];
    const dispatch = createPrefixDispatchRouter({ deepSplitPrefixes: ["issues"] });

    const r0 = Router();
    r0.get("/issues/:id", () => {
      calls.push("order-0-throws");
      throw new Error("recoverable");
    });

    const r1 = Router();
    r1.get("/issues/:id", (_req, _res, next) => {
      calls.push("order-1-skipped");
      next();
    });

    const r2 = Router();
    r2.get("/issues/:id", (_req, _res, next) => {
      calls.push("order-2-skipped");
      next();
    });

    const r4 = Router();
    r4.get("/issues/:id", (req, res) => {
      calls.push("order-4-runs");
      res.json({ id: req.params.id, calls });
    });

    dispatch.use(r0);
    dispatch.use(r1);
    dispatch.use(r2);
    dispatch.use((err: unknown, _req: Request, _res: Response, next: NextFunction) => {
      calls.push(`order-3-err:${err instanceof Error ? err.message : "unknown"}`);
      next();
    });
    dispatch.use(r4);

    const app = express();
    app.use("/api", dispatch);

    const res = await request(app).get("/api/issues/42").expect(200);
    expect(res.body).toEqual({
      id: "42",
      calls: ["order-0-throws", "order-3-err:recoverable", "order-4-runs"],
    });
  });

  it("indexes real createApp routes with zero fallbacks and preserves ETag 304 on later /api/issues/:issueId routes", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "prefix-dispatch-app-"));
    const issueId = "11111111-1111-4111-8111-111111111111";
    const companyId = "22222222-2222-4222-8222-222222222222";
    const mockSelectBuilder = (table?: unknown) => {
      const rows = table === issues ? [{ id: issueId, companyId }] : [];
      const chain: Record<string, unknown> = {
        from: (target: unknown) => mockSelectBuilder(target),
        where: () => chain,
        orderBy: () => chain,
        limit: () => chain,
        offset: () => chain,
        innerJoin: () => chain,
        leftJoin: () => chain,
        innerJoinLateral: () => chain,
        leftJoinLateral: () => chain,
        groupBy: () => chain,
        having: () => chain,
        for: () => chain,
        as: () => new Proxy({}, { get: () => null }),
        prepare: () => ({ execute: async () => rows, all: async () => rows }),
        then: (resolve: (val: unknown) => unknown, reject?: (err: unknown) => unknown) =>
          Promise.resolve(rows).then(resolve, reject),
      };
      return chain;
    };
    const mockDbSurface = {
      select: () => mockSelectBuilder(),
      selectDistinct: () => mockSelectBuilder(),
      execute: async () => [],
      query: new Proxy({}, {
        get: () => ({
          findFirst: async () => undefined,
          findMany: async () => [],
        }),
      }),
      insert: () => ({ values: () => ({ onConflictDoUpdate: () => ({ returning: async () => [] }), returning: async () => [] }) }),
      update: () => ({ set: () => ({ where: () => ({ returning: async () => [] }) }) }),
      delete: () => ({ where: () => ({ returning: async () => [] }) }),
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(mockDbSurface),
    };
    const mockDb = installDatabaseWorkSignals(mockDbSurface) as unknown as Db;

    const noopStorage: StorageService = {
      provider: "local_disk",
      putFile: async () => ({
        provider: "local_disk",
        objectKey: "noop",
        contentType: "application/octet-stream",
        byteSize: 0,
        sha256: "0".repeat(64),
        originalFilename: null,
      }),
      getObject: async () => {
        throw new Error("unused");
      },
      headObject: async () => ({ exists: false }),
      deleteObject: async () => {},
    };

    const app = await createApp(mockDb, {
      uiMode: "none",
      serverPort: 0,
      storageService: noopStorage,
      deploymentMode: "local_trusted",
      deploymentExposure: "private",
      allowedHostnames: ["127.0.0.1", "localhost"],
      bindHost: "127.0.0.1",
      authReady: true,
      companyDeletionEnabled: false,
      managedPluginAutoInstall: [],
      decisionServiceOptions: {} as never,
      serverMetricsEnabled: false,
      localPluginDir: join(tempDir, "plugins"),
    });

    try {
      const apiDispatch = app.locals.apiDispatch as PrefixDispatchRouter | undefined;
      expect(apiDispatch).toBeDefined();
      const summary = apiDispatch!.inspect();
      expect(summary.totalMounts).toBeGreaterThan(50);
      expect(summary.fallbackMounts).toBe(0);
      expect(summary.indexedMounts).toBe(summary.totalMounts);

      const first = await request(app).get(`/api/issues/${issueId}/browsers`).expect(200);
      expect(first.headers.etag).toBeTruthy();
      expect(first.headers["cache-control"]).toBe("private, must-revalidate");

      const second = await request(app)
        .get(`/api/issues/${issueId}/browsers`)
        .set("If-None-Match", first.headers.etag!)
        .expect(304);
      expect(second.text).toBe("");
    } finally {
      await app.locals.paperclipShutdown?.();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("prefix dispatch deterministic visit-count reduction", () => {
  it("cuts visited sub-routers vs flat linear Router with exact routing parity", () => {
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
    const apiDispatch = createPrefixDispatchRouter({ deepSplitPrefixes: ["companies", "issues"] });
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
      return { matched };
    };

    const iterations = 25;
    linearVisits = 0;
    const linearResult = runBatch(linearApi, iterations);
    const linearAvgVisits = linearVisits / iterations;

    prefixVisits = 0;
    const prefixResult = runBatch(prefixApi, iterations);
    const prefixAvgVisits = prefixVisits / iterations;

    expect(linearResult.matched).toBe(iterations);
    expect(prefixResult.matched).toBe(iterations);
    expect(prefixAvgVisits).toBeLessThan(2);
    expect(linearAvgVisits).toBeGreaterThan(50);
  });
});
