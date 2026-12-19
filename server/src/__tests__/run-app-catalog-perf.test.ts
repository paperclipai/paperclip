import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  connectionGrants,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  issues,
  toolConnectionInstalls,
  toolPolicies,
  toolProfiles,
} from "@paperclipai/db";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { runAppCatalog } from "../services/native-runtime/run-app-catalog.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries } from "./helpers/query-plan.js";
import { createListingFixture } from "./helpers/tool-gateway-listing-fixture.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("runAppCatalog direct-tool batching and query budget", () => {
  let db!: ReturnType<typeof createDb>;
  let database!: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-run-app-catalog-perf-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  it("resolves 120 direct tool candidates in a single resolveRunTools pass with 1 audit write and enforces batch/mode/install boundaries", async () => {
    const f = await createListingFixture(db, 120);
    const companyId = f.company.id;
    const agentId = f.agent.id;
    const connectionId = f.connection.id;
    const binding = { companyId, agentId, runId: f.run.id, issueId: f.issue.id };

    await db.insert(toolConnectionInstalls).values({
      companyId,
      connectionId,
      targetType: "agent",
      targetId: agentId,
    });
    await db.insert(connectionGrants).values({
      companyId,
      connectionId,
      kind: "organization",
      isDefault: true,
    });
    await db.update(toolProfiles).set({ defaultAction: "allow" }).where(eq(toolProfiles.companyId, companyId));
    await db.delete(toolPolicies).where(eq(toolPolicies.companyId, companyId));

    const gateway = createToolGatewayService(db);
    const resolveSpy = vi.spyOn(gateway, "resolveRunTools");
    const catalog = runAppCatalog(db, gateway, binding);

    const { result, queries } = await captureClientQueries(db, () =>
      catalog.select(
        {
          toolCatalog: {
            maxOperations: 200,
            maxBytes: 512 * 1024,
          },
        },
        [],
      ),
    );

    expect(result.definitions.length).toBeGreaterThan(80);
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(resolveSpy.mock.calls[0]![0].catalogEntryIds).toHaveLength(120);

    const sessionReads = queries.filter((q) =>
      q.query.includes('from "tool_gateway_sessions"'),
    );
    const auditInserts = queries.filter((q) =>
      q.query.includes('insert into "tool_access_audit_events"'),
    );
    expect(sessionReads).toHaveLength(1);
    expect(auditInserts).toHaveLength(2);

    const auth = await catalog.authenticate();
    const resolvedAll = await gateway.resolveRunTools({
      ...auth,
      catalogEntryIds: f.entries.map((entry) => entry.id),
    });
    expect(resolvedAll).toHaveLength(120);

    const oversized = Array.from({ length: 257 }, () => randomUUID());
    await expect(
      gateway.resolveRunTools({ ...auth, catalogEntryIds: oversized }),
    ).rejects.toThrow("Invalid tool candidate batch");

    await db.update(issues).set({ workMode: "planning" }).where(eq(issues.id, binding.issueId));
    const planningCatalog = runAppCatalog(db, gateway, binding);
    const planningResult = await planningCatalog.select(
      {
        toolCatalog: {
          maxOperations: 200,
          maxBytes: 512 * 1024,
        },
      },
      [],
    );
    const expectedReadOnlyCount = f.entries.filter((entry) => entry.riskLevel === "read").length;
    expect(expectedReadOnlyCount).toBeGreaterThan(0);
    expect(expectedReadOnlyCount).toBeLessThan(120);
    expect(planningResult.definitions).toHaveLength(expectedReadOnlyCount);

    await db.delete(toolConnectionInstalls).where(eq(toolConnectionInstalls.connectionId, connectionId));
    const uninstalledCatalog = runAppCatalog(db, gateway, binding);
    const uninstalledResult = await uninstalledCatalog.select(
      {
        toolCatalog: {
          maxOperations: 200,
          maxBytes: 512 * 1024,
        },
      },
      [],
    );
    expect(uninstalledResult.definitions).toHaveLength(0);

    catalog.close();
    planningCatalog.close();
    uninstalledCatalog.close();
  });
});
