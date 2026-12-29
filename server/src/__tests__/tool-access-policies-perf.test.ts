import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import {
  toolCatalogEntries,
  toolConnections,
  toolPolicies,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { forbidden } from "../errors.js";

const mockAuthorize = vi.hoisted(() => vi.fn());
const mockCapability = vi.hoisted(() => vi.fn());

vi.mock("../services/connection-management.js", async () => {
  const actual = await vi.importActual<typeof import("../services/connection-management.js")>(
    "../services/connection-management.js",
  );
  return {
    ...actual,
    connectionManagementService: () => ({
      authorize: (...args: unknown[]) => mockAuthorize(...args),
      capability: (...args: unknown[]) => mockCapability(...args),
      authorizeBindingTarget: vi.fn(),
      describeAgentInstallCapabilities: vi.fn(),
    }),
  };
});

import { toolAccessRoutes } from "../routes/tool-access.js";
import { filterConnectionManagementPolicies } from "../routes/connection-management-authz.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMockDb(tableHandlers: Map<unknown, () => Promise<unknown[]> | unknown[]>) {
  const queryCounts = new Map<unknown, number>();
  const db = {
    select: () => ({
      from: (table: unknown) => {
        queryCounts.set(table, (queryCounts.get(table) ?? 0) + 1);
        const execute = () => {
          const handler = tableHandlers.get(table);
          return Promise.resolve(handler ? handler() : []);
        };
        const builder: Record<string, unknown> = {
          leftJoin: () => builder,
          innerJoin: () => builder,
          where: () => builder,
          orderBy: () => builder,
          limit: () => builder,
          then: (
            onFulfilled?: (value: unknown[]) => unknown,
            onRejected?: (reason: unknown) => unknown,
          ) => execute().then(onFulfilled, onRejected),
        };
        return builder;
      },
    }),
  } as unknown as Db;
  return { db, queryCounts };
}

const now = new Date("2026-04-10T12:00:00.000Z");

function makePolicyRow(id: string, priority: number, selectors: Record<string, unknown>) {
  return {
    id,
    companyId: "company-1",
    name: `Policy ${priority}`,
    description: null,
    policyType: "allow",
    priority,
    enabled: true,
    selectors,
    conditions: null,
    config: null,
    createdByAgentId: null,
    createdByUserId: "user-1",
    createdAt: now,
    updatedAt: now,
  };
}

function createApp(db: Db, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", toolAccessRoutes(db, { deploymentMode: "authenticated", deploymentExposure: "private" }));
  app.use(errorHandler);
  return app;
}

describe("GET /api/companies/:companyId/tools/policies performance and authz", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("overlaps managementGuard authorization and policySvc.listPolicies concurrently", async () => {
    const authDeferred = deferred<unknown>();
    const policiesDeferred = deferred<unknown[]>();

    let authStarted = false;
    let policiesStarted = false;

    mockAuthorize.mockImplementation((actor, action, resource) => {
      authStarted = true;
      return authDeferred.promise.then(() => ({
        actor,
        responsibleUserId: "user-1",
        resource,
        workContext: { runId: null, issueId: null, projectId: null },
        decision: { allowed: true, reason: "allowed" },
        audit: { authorization: { action, operation: resource.operation, reason: "allowed" } },
        reauthorize: async () => undefined,
      }));
    });

    const policyRow = makePolicyRow("11111111-1111-4111-8111-111111111111", 100, {});
    const { db } = makeMockDb(
      new Map<unknown, () => Promise<unknown[]> | unknown[]>([
        [
          toolPolicies,
          () => {
            policiesStarted = true;
            return policiesDeferred.promise;
          },
        ],
      ]),
    );

    const app = createApp(db, {
      type: "board",
      userId: "user-1",
      companyIds: ["company-1"],
      source: "session",
      isInstanceAdmin: false,
    });

    const pending = request(app)
      .get("/api/companies/company-1/tools/policies")
      .then((res) => res);
    await vi.waitFor(() => {
      expect(authStarted).toBe(true);
      expect(policiesStarted).toBe(true);
    });

    authDeferred.resolve(undefined);
    policiesDeferred.resolve([policyRow]);

    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.body.policies).toHaveLength(1);
    expect(res.body.policies[0].id).toBe(policyRow.id);
  });

  it("fails closed without loading policies for cross-company, unauthenticated, or denied requests", async () => {
    const { db, queryCounts } = makeMockDb(
      new Map<unknown, () => Promise<unknown[]> | unknown[]>([
        [toolPolicies, () => [makePolicyRow("11111111-1111-4111-8111-111111111111", 100, {})]],
      ]),
    );

    const foreignApp = createApp(db, {
      type: "board",
      userId: "user-1",
      companyIds: ["company-1"],
      source: "session",
      isInstanceAdmin: false,
    });
    const foreignRes = await request(foreignApp).get("/api/companies/company-2/tools/policies");
    expect(foreignRes.status).toBe(403);
    expect(queryCounts.get(toolPolicies) ?? 0).toBe(0);

    const anonApp = createApp(db, { type: "none" });
    const anonRes = await request(anonApp).get("/api/companies/company-1/tools/policies");
    expect(anonRes.status).toBe(401);
    expect(queryCounts.get(toolPolicies) ?? 0).toBe(0);

    mockAuthorize.mockRejectedValueOnce(forbidden("Missing connections:profiles permission"));
    const deniedRes = await request(foreignApp).get("/api/companies/company-1/tools/policies");
    expect(deniedRes.status).toBe(403);
  });

  it("batches application and catalog lookups and bounds agent capability checks to <= 4 concurrent", async () => {
    const appIds = [
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
    ];
    const catalogIds = [
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3",
    ];
    const connIds = [
      "cccccccc-cccc-4ccc-8ccc-ccccccccccc1",
      "cccccccc-cccc-4ccc-8ccc-ccccccccccc2",
      "cccccccc-cccc-4ccc-8ccc-ccccccccccc3",
      "cccccccc-cccc-4ccc-8ccc-ccccccccccc4",
      "cccccccc-cccc-4ccc-8ccc-ccccccccccc5",
      "cccccccc-cccc-4ccc-8ccc-ccccccccccc6",
    ];
    const deniedConnId = connIds[4]!;

    const policies = [
      makePolicyRow("11111111-1111-4111-8111-111111111101", 100, { applicationId: appIds[0] }),
      makePolicyRow("11111111-1111-4111-8111-111111111102", 200, { applicationId: appIds[1] }),
      makePolicyRow("11111111-1111-4111-8111-111111111103", 300, { applicationId: appIds[2] }),
      makePolicyRow("11111111-1111-4111-8111-111111111104", 400, { catalogEntryId: catalogIds[0] }),
      makePolicyRow("11111111-1111-4111-8111-111111111105", 500, { catalogEntryId: catalogIds[1] }),
      makePolicyRow("11111111-1111-4111-8111-111111111106", 600, { catalogEntryId: catalogIds[2] }),
    ];

    mockAuthorize.mockImplementation(async (actor, action, resource) => ({
      actor,
      responsibleUserId: "user-1",
      resource,
      workContext: { runId: null, issueId: null, projectId: null },
      decision: { allowed: true, reason: "allowed" },
      audit: { authorization: { action, operation: resource.operation, reason: "allowed" } },
      reauthorize: async () => undefined,
    }));

    let inFlight = 0;
    let maxInFlight = 0;
    const checkedResources: string[] = [];
    mockCapability.mockImplementation(async (_actor, _action, resource: { connectionId?: string }) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      checkedResources.push(resource.connectionId ?? "root");
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      return {
        allowed: resource.connectionId !== deniedConnId,
        reason: resource.connectionId !== deniedConnId ? "allowed" : "denied",
        operation: "GET /companies/:companyId/tools/policies",
      };
    });

    const { db, queryCounts } = makeMockDb(
      new Map<unknown, () => Promise<unknown[]> | unknown[]>([
        [
          toolPolicies,
          () => policies,
        ],
        [
          toolConnections,
          () => [
            { applicationId: appIds[0], connectionId: connIds[0] },
            { applicationId: appIds[1], connectionId: connIds[1] },
            { applicationId: appIds[2], connectionId: connIds[2] },
          ],
        ],
        [
          toolCatalogEntries,
          () => [
            { id: catalogIds[0], connectionId: connIds[3] },
            { id: catalogIds[1], connectionId: connIds[4] },
            { id: catalogIds[2], connectionId: connIds[5] },
          ],
        ],
      ]),
    );

    const dbWithMemberships = {
      ...db,
      select: () => ({
        from: (table: unknown) => {
          if (table !== toolPolicies && table !== toolConnections && table !== toolCatalogEntries) {
            const rows = [
              { principalType: "agent", principalId: "agent-1" },
              { principalType: "user", principalId: "user-1" },
            ];
            const builder: Record<string, unknown> = {
              where: () => builder,
              then: (onFulfilled?: (v: unknown[]) => unknown, onRejected?: (e: unknown) => unknown) =>
                Promise.resolve(rows).then(onFulfilled, onRejected),
            };
            return builder;
          }
          return (db.select as () => { from: (t: unknown) => unknown })().from(table);
        },
      }),
    } as unknown as Db;

    const app = createApp(dbWithMemberships, {
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      onBehalfOfUserId: "user-1",
      onBehalfOfMemberships: [{ companyId: "company-1", membershipRole: "operator", status: "active" }],
      source: "agent_key",
    });

    const res = await request(app).get("/api/companies/company-1/tools/policies");
    expect(res.status).toBe(200);
    expect((res.body.policies as Array<{ id: string }>).map((row) => row.id)).toEqual([
      "11111111-1111-4111-8111-111111111101",
      "11111111-1111-4111-8111-111111111102",
      "11111111-1111-4111-8111-111111111103",
      "11111111-1111-4111-8111-111111111104",
      "11111111-1111-4111-8111-111111111106",
    ]);
    expect(queryCounts.get(toolConnections)).toBe(1);
    expect(queryCounts.get(toolCatalogEntries)).toBe(1);
    expect(checkedResources.filter((entry) => entry === "root")).toHaveLength(1);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(4);
  });

  it("hides root-only policies when a target-scoped agent queries with ?agent=<targetId>", async () => {
    const allowedTargetAgentId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
    const rootOnlyPolicy = makePolicyRow("11111111-1111-4111-8111-111111111110", 100, {});

    mockAuthorize.mockImplementation(async (actor, action, resource, options?: { targetAgentIds?: string[] }) => {
      if (!options?.targetAgentIds?.includes(allowedTargetAgentId)) {
        throw forbidden("Scoped grant does not cover unscoped root");
      }
      return {
        actor,
        responsibleUserId: "user-1",
        resource,
        workContext: { runId: null, issueId: null, projectId: null },
        decision: { allowed: true, reason: "allowed" },
        audit: { authorization: { action, operation: resource.operation, reason: "allowed" } },
        reauthorize: async () => undefined,
      };
    });

    mockCapability.mockImplementation(async (_actor, _action, resource: { targetAgentId?: string }) => ({
      allowed: resource.targetAgentId === allowedTargetAgentId,
      reason: resource.targetAgentId === allowedTargetAgentId ? "allowed" : "denied",
      operation: "GET /companies/:companyId/tools/policies",
    }));

    const { db } = makeMockDb(
      new Map<unknown, () => Promise<unknown[]> | unknown[]>([
        [toolPolicies, () => [rootOnlyPolicy]],
      ]),
    );

    const dbWithMemberships = {
      ...db,
      select: () => ({
        from: (table: unknown) => {
          if (table !== toolPolicies) {
            const rows = [
              { principalType: "agent", principalId: "agent-1" },
              { principalType: "user", principalId: "user-1" },
            ];
            const builder: Record<string, unknown> = {
              where: () => builder,
              then: (onFulfilled?: (v: unknown[]) => unknown, onRejected?: (e: unknown) => unknown) =>
                Promise.resolve(rows).then(onFulfilled, onRejected),
            };
            return builder;
          }
          return (db.select as () => { from: (t: unknown) => unknown })().from(table);
        },
      }),
    } as unknown as Db;

    const app = createApp(dbWithMemberships, {
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      onBehalfOfUserId: "user-1",
      onBehalfOfMemberships: [{ companyId: "company-1", membershipRole: "operator", status: "active" }],
      source: "agent_key",
    });

    const res = await request(app).get(`/api/companies/company-1/tools/policies?agent=${allowedTargetAgentId}`);
    expect(res.status).toBe(200);
    expect(res.body.policies).toEqual([]);
  });

  it("skips profile capability reads when root or an earlier selector already denies the policy", async () => {
    const deniedConnectionId = "cccccccc-cccc-4ccc-8ccc-ccccccccccc9";
    const allowedConnectionId = "cccccccc-cccc-4ccc-8ccc-ccccccccccc8";
    const skippedProfileId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
    const checkedProfileId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2";
    const deniedRow = makePolicyRow("11111111-1111-4111-8111-111111111121", 100, {
      connectionId: deniedConnectionId,
      profileId: skippedProfileId,
    });
    const allowedRow = makePolicyRow("11111111-1111-4111-8111-111111111122", 200, {
      connectionId: allowedConnectionId,
      profileId: checkedProfileId,
    });

    mockAuthorize.mockImplementation(async (actor, action, resource) => ({
      actor,
      responsibleUserId: "user-1",
      resource,
      workContext: { runId: null, issueId: null, projectId: null },
      decision: { allowed: true, reason: "allowed" },
      audit: { authorization: { action, operation: resource.operation, reason: "allowed" } },
      reauthorize: async () => undefined,
    }));

    const seenProfileIds: string[] = [];
    mockCapability.mockImplementation(async (_actor, _action, resource: { connectionId?: string; profileId?: string }) => {
      if (resource.profileId) seenProfileIds.push(resource.profileId);
      const allowed = resource.connectionId !== deniedConnectionId;
      return {
        allowed,
        reason: allowed ? "allowed" : "denied",
        operation: "GET /companies/:companyId/tools/policies",
      };
    });

    const { db } = makeMockDb(
      new Map<unknown, () => Promise<unknown[]> | unknown[]>([
        [toolPolicies, () => [deniedRow, allowedRow]],
      ]),
    );

    const dbWithMemberships = {
      ...db,
      select: () => ({
        from: (table: unknown) => {
          if (table !== toolPolicies) {
            const rows = [
              { principalType: "agent", principalId: "agent-1" },
              { principalType: "user", principalId: "user-1" },
            ];
            const builder: Record<string, unknown> = {
              where: () => builder,
              then: (onFulfilled?: (v: unknown[]) => unknown, onRejected?: (e: unknown) => unknown) =>
                Promise.resolve(rows).then(onFulfilled, onRejected),
            };
            return builder;
          }
          return (db.select as () => { from: (t: unknown) => unknown })().from(table);
        },
      }),
    } as unknown as Db;

    const app = createApp(dbWithMemberships, {
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      onBehalfOfUserId: "user-1",
      onBehalfOfMemberships: [{ companyId: "company-1", membershipRole: "operator", status: "active" }],
      source: "agent_key",
    });

    const res = await request(app).get("/api/companies/company-1/tools/policies");
    expect(res.status).toBe(200);
    expect((res.body.policies as Array<{ id: string }>).map((row) => row.id)).toEqual([allowedRow.id]);
    expect(seenProfileIds).toEqual([checkedProfileId]);
  });

  it("throws 403 from filterConnectionManagementPolicies when an agent has no context even if rows is empty", async () => {
    const { db } = makeMockDb(new Map());
    const fakeReq = {
      actor: {
        type: "agent",
        agentId: "agent-1",
        companyId: "company-1",
        onBehalfOfUserId: "user-1",
        source: "agent_key",
      },
      query: {},
    } as unknown as express.Request;

    await expect(filterConnectionManagementPolicies(db, fakeReq, [])).rejects.toMatchObject({
      status: 403,
    });
  });
});
