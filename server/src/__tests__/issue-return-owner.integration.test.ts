import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import {
  activityLog, agents, companies, createDb, issues,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import { issueRoutes } from "../routes/issues.js";
import { errorHandler } from "../middleware/error-handler.js";
import { createStorageService } from "../storage/service.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.js";

const support = await getEmbeddedPostgresTestSupport();

it.skipIf(!support.supported)("rolls back a pending review owner change if its audit insert fails", {
  timeout: EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
}, async () => {
  const database = await startEmbeddedPostgresTestDatabase("return-owner-");
  const db = createDb(database.connectionString);
  try {
    const companyId = randomUUID();
    const reviewer = randomUUID();
    const next = randomUUID();
    const delivery = randomUUID();
    const attempt = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Review" });
    await db.insert(agents).values([reviewer, next, delivery].map(id => ({ id, companyId, name: id, status: "idle" })));
    const policy = normalizeIssueExecutionPolicy({
      stages: [reviewer, next].map(agentId => ({ type: "review", participants: [{ type: "agent", agentId }] })),
    })!;
    const state = {
      status: "pending", currentStageId: policy.stages[0]!.id, currentStageIndex: 0,
      currentStageType: "review", currentStageAttemptId: attempt,
      currentParticipant: { type: "agent", agentId: reviewer },
      returnAssignee: { type: "agent", agentId: next }, completedStageIds: [],
      lastDecisionId: null, lastDecisionOutcome: null, changesRequestedCount: 1,
    };
    const id = randomUUID();
    await db.insert(issues).values({
      id, companyId, title: "Review", status: "in_review", assigneeAgentId: reviewer,
      executionPolicy: { ...policy }, executionState: state,
    });

    // Sequence changes survive rollback. Advance only if the audit sees the new owner.
    await db.execute(sql`CREATE SEQUENCE repair_seen`);
    await db.execute(sql`
      CREATE FUNCTION fail_repair() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'issue.return_owner_repaired' AND EXISTS (
          SELECT 1 FROM issues WHERE id = NEW.entity_id::uuid
          AND execution_state #>> '{returnAssignee,agentId}' = NEW.details #>> '{returnAssignee,agentId}'
        ) THEN
          PERFORM nextval('repair_seen');
          RAISE EXCEPTION 'Audit unavailable';
        END IF;
        RETURN NEW;
      END $$`);
    await db.execute(sql`CREATE TRIGGER reject_repair BEFORE INSERT ON activity_log
      FOR EACH ROW EXECUTE FUNCTION fail_repair()`);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", source: "local_implicit", userId: "local-board", isInstanceAdmin: true };
      next();
    });
    app.use("/api", issueRoutes(db, createStorageService(createLocalDiskStorageProvider(tmpdir()))));
    app.use(errorHandler);
    const response = await request(app).post(`/api/issues/${id}/recovery-actions/repair-return-owner`).send({
      expectedStageId: state.currentStageId, expectedAttemptId: attempt, expectedReturnAgentId: next,
      expectedPolicy: policy, returnAgentId: delivery, reason: "Restore delivery",
    });
    expect(response.status, JSON.stringify(response.body)).toBe(500);
    const [seen] = await db.execute(sql`SELECT is_called FROM repair_seen`);
    expect(seen?.is_called).toBe(true);
    const [saved] = await db.select().from(issues).where(eq(issues.id, id));
    expect(saved?.executionState).toEqual(state);
    expect(await db.select().from(activityLog).where(eq(activityLog.entityId, id))).toEqual([]);
  } finally {
    await db.$client.end({ timeout: 5 }).catch(() => undefined);
    await database.cleanup();
  }
});
