import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { issues, projects, routineRuns, routineTriggers, routines } from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";

const mockIssueGetById = vi.hoisted(() => vi.fn());
const mockRoutineService = vi.hoisted(() => ({
  get: vi.fn(),
  getDetail: vi.fn(),
  hydrateDetail: vi.fn(),
}));
const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
}));

vi.mock("../services/issues.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/issues.js")>();
  return {
    ...actual,
    issueService: (...args: unknown[]) => ({
      ...(actual.issueService as (...a: unknown[]) => Record<string, unknown>)(...args),
      getById: mockIssueGetById,
    }),
  };
});

import { routineService } from "../services/routines.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const ROUTINE_ID = "33333333-3333-4333-8333-333333333333";
const PARENT_ISSUE_ID = "44444444-4444-4444-8444-444444444444";

describe("routineService.getDetail lightweight parentIssue projection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("projects parentIssue directly from issues without calling issueService.getById", async () => {
    const updatedAt = new Date("2026-03-20T00:00:00.000Z");
    const routineRow = {
      id: ROUTINE_ID,
      companyId: COMPANY_ID,
      projectId: null,
      goalId: null,
      parentIssueId: PARENT_ISSUE_ID,
      title: "Daily summary",
      description: null,
      assigneeAgentId: null,
      responsibleUserId: null,
      priority: "medium",
      status: "active",
      concurrencyPolicy: "coalesce_if_active",
      catchUpPolicy: "skip_missed",
      activityGatePolicy: "always",
      activityGateScope: "company",
      originKind: "user",
      originId: null,
      variables: [],
      env: null,
      latestRevisionId: null,
      latestRevisionNumber: 1,
      createdByAgentId: null,
      createdByUserId: "user-1",
      updatedByAgentId: null,
      updatedByUserId: "user-1",
      lastTriggeredAt: null,
      lastEnqueuedAt: null,
      createdAt: updatedAt,
      updatedAt,
    };

    const parentIssueSummary = {
      id: PARENT_ISSUE_ID,
      identifier: "ACME-42",
      title: "Parent epic",
      status: "in_progress",
      priority: "high",
      updatedAt,
    };

    const issueSelects: Array<Record<string, unknown> | undefined> = [];

    const dbStub = {
      select(fields?: Record<string, unknown>) {
        return {
          from(table: unknown) {
            if (table === routines) {
              return {
                where: () => Promise.resolve([routineRow]),
              };
            }
            if (table === issues) {
              issueSelects.push(fields);
              const chain: Record<string, unknown> = {
                innerJoin: () => chain,
                where: () => {
                  const result = fields && "identifier" in fields && Object.keys(fields).length === 6
                    ? [parentIssueSummary]
                    : [];
                  const promise = Promise.resolve(result) as Promise<unknown[]> & {
                    orderBy?: () => { limit: () => Promise<unknown[]> };
                  };
                  promise.orderBy = () => ({ limit: () => Promise.resolve([]) });
                  return promise;
                },
              };
              return chain;
            }
            if (table === routineTriggers) {
              return {
                where: () => ({
                  orderBy: () => Promise.resolve([]),
                }),
              };
            }
            if (table === routineRuns) {
              const chain: Record<string, unknown> = {
                leftJoin: () => chain,
                where: () => ({
                  orderBy: () => ({
                    limit: () => Promise.resolve([]),
                  }),
                }),
              };
              return chain;
            }
            if (table === projects) {
              return {
                where: () => Promise.resolve([]),
              };
            }
            // Documents / plugin entity metadata / other auxiliary reads return empty arrays
            const emptyChain: Record<string, unknown> = {
              innerJoin: () => emptyChain,
              leftJoin: () => emptyChain,
              where: () => {
                const promise = Promise.resolve([]) as Promise<unknown[]> & {
                  orderBy?: () => { limit: () => Promise<unknown[]> };
                  limit?: () => Promise<unknown[]>;
                };
                promise.orderBy = () => ({ limit: () => Promise.resolve([]) });
                promise.limit = () => Promise.resolve([]);
                return promise;
              },
            };
            return emptyChain;
          },
        };
      },
    };

    const svc = routineService(dbStub as never);
    const detail = await svc.getDetail(ROUTINE_ID);

    expect(mockIssueGetById).not.toHaveBeenCalled();
    expect(detail?.parentIssue).toEqual(parentIssueSummary);
    expect(
      issueSelects.some((fields) =>
        fields !== undefined
        && Object.keys(fields).sort().join(",") === "id,identifier,priority,status,title,updatedAt",
      ),
    ).toBe(true);
  });
});

describe("GET /api/routines/:id overlap and fail-closed access", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function buildApp(actor: Express.Request["actor"]) {
    vi.resetModules();
    vi.doMock("../services/routines.js", () => ({
      routineService: () => mockRoutineService,
    }));
    vi.doMock("../services/access.js", () => ({
      accessService: () => mockAccessService,
    }));
    vi.doMock("../services/document-annotations.js", () => ({
      documentAnnotationService: () => ({}),
    }));
    const { routineRoutes } = await import("../routes/routines.js");
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", routineRoutes({} as never));
    app.use(errorHandler);
    return app;
  }

  it("overlaps hydrateDetail with canChangeResponsibleUser after verifying company access", async () => {
    const app = await buildApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [COMPANY_ID],
      memberships: [{ companyId: COMPANY_ID, membershipRole: "operator", status: "active" }],
    });

    const baseRow = { id: ROUTINE_ID, companyId: COMPANY_ID, title: "Daily summary" };
    mockRoutineService.get.mockResolvedValue(baseRow);

    let resolveHydrate!: (value: Record<string, unknown>) => void;
    mockRoutineService.hydrateDetail.mockImplementation(
      () => new Promise<Record<string, unknown>>((resolve) => { resolveHydrate = resolve; }),
    );
    let canUserCalledWhileHydrating = false;
    mockAccessService.canUser.mockImplementation(async () => {
      canUserCalledWhileHydrating = true;
      resolveHydrate({ ...baseRow, triggers: [], recentRuns: [], project: null, assignee: null, parentIssue: null, activeIssue: null });
      return true;
    });

    const res = await request(app).get(`/api/routines/${ROUTINE_ID}`);

    expect(res.status).toBe(200);
    expect(canUserCalledWhileHydrating).toBe(true);
    expect(mockRoutineService.get).toHaveBeenCalledWith(ROUTINE_ID);
    expect(mockRoutineService.hydrateDetail).toHaveBeenCalledWith(baseRow);
    expect(mockAccessService.canUser).toHaveBeenCalledWith(COMPANY_ID, "user-1", "tasks:assign");
    expect(res.body.canChangeResponsibleUser).toBe(true);
  });

  it("fails closed with 404/403 before running hydrateDetail or canChangeResponsibleUser", async () => {
    const app = await buildApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [COMPANY_ID],
      memberships: [{ companyId: COMPANY_ID, membershipRole: "operator", status: "active" }],
    });

    mockRoutineService.get.mockResolvedValueOnce(null);
    const missing = await request(app).get(`/api/routines/${ROUTINE_ID}`);
    expect(missing.status).toBe(404);
    expect(mockRoutineService.hydrateDetail).not.toHaveBeenCalled();
    expect(mockAccessService.canUser).not.toHaveBeenCalled();

    mockRoutineService.get.mockResolvedValueOnce({ id: ROUTINE_ID, companyId: OTHER_COMPANY_ID });
    const crossCompany = await request(app).get(`/api/routines/${ROUTINE_ID}`);
    expect([403, 404]).toContain(crossCompany.status);
    expect(mockRoutineService.hydrateDetail).not.toHaveBeenCalled();
    expect(mockAccessService.canUser).not.toHaveBeenCalled();
  });
});
