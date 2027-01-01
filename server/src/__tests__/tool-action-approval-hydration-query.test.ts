import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  approvals,
  companies,
  createDb,
  issueApprovals,
  issues,
  toolActionRequests,
  toolInvocations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { hydrateToolActionApprovals } from "../services/tool-action-approval-hydration.js";

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)(
  "hydrateToolActionApprovals statement-metered Postgres queries",
  () => {
    let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
    let db: ReturnType<typeof createDb>;
    let meter: ReturnType<typeof meterDatabaseStatements>;

    beforeAll(async () => {
      database = await startEmbeddedPostgresTestDatabase("paperclip-tool-approval-hydrate-");
      db = createDb(database.connectionString);
      meter = meterDatabaseStatements(db, database.connectionString);
    }, 30_000);

    afterAll(async () => {
      meter?.uninstall();
      await db?.$client.end({ timeout: 5 });
      await database?.cleanup();
    }, 60_000);

    it("executes 0 statements for non-tool approvals, 1 constant wave for N tool approvals, and blocks forged actionRequestId references", async () => {
      const companyId = randomUUID();
      const issueId = randomUUID();
      const approvalIds = [randomUUID(), randomUUID(), randomUUID()];
      const forgedApprovalId = randomUUID();
      const actionRequestIds = [randomUUID(), randomUUID(), randomUUID()];
      const invocationIds = [randomUUID(), randomUUID(), randomUUID()];

      await db.insert(companies).values({
        id: companyId,
        name: "Hydration Meter Co",
        issuePrefix: `H${companyId.slice(0, 6).toUpperCase()}`,
      });
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Triage Plain support queue",
        identifier: `H-${companyId.slice(0, 4).toUpperCase()}-1`,
        status: "in_progress",
        priority: "medium",
      });

      const seededApprovals: Array<{
        id: string;
        companyId: string;
        type: string;
        payload: Record<string, unknown>;
      }> = [];

      for (let i = 0; i < approvalIds.length; i += 1) {
        const approvalId = approvalIds[i]!;
        const invocationId = invocationIds[i]!;
        const actionRequestId = actionRequestIds[i]!;

        const payload: Record<string, unknown> = {
          source: "tool_gateway",
          actionRequestId,
          invocationId,
          tool: "mcp.app-gallery-plain-abfd81a1-8f7b-4717-868c-9da4c3db458c-183a6088:markthreadasdone",
          risk: "destructive",
          argumentsHash: `hash-${i}`,
        };

        await db.insert(approvals).values({
          id: approvalId,
          companyId,
          type: "request_board_approval",
          payload,
        });
        await db.insert(issueApprovals).values({
          companyId,
          issueId,
          approvalId,
        });
        await db.insert(toolInvocations).values({
          id: invocationId,
          companyId,
          issueId,
          applicationKey: "plain",
          riskLevel: "destructive",
          toolName:
            "mcp.app-gallery-plain-abfd81a1-8f7b-4717-868c-9da4c3db458c-183a6088:markthreadasdone",
        });
        await db.insert(toolActionRequests).values({
          id: actionRequestId,
          companyId,
          invocationId,
          issueId,
          approvalId,
          canonicalArgumentsHash: `hash-${i}`,
          canonicalArgumentsSummary: {
            summary: JSON.stringify({
              subject: `Customer thread #${i + 1}`,
              customerEmail: `user${i + 1}@acme.io`,
            }),
            truncated: false,
            redactedKeys: [],
          },
          previewMarkdown: `Mark thread as done for Customer thread #${i + 1}`,
        });

        seededApprovals.push({
          id: approvalId,
          companyId,
          type: "request_board_approval",
          payload,
        });
      }

      // Forged approval referencing actionRequestIds[0] (owned by approvalIds[0])
      const forgedPayload: Record<string, unknown> = {
        source: "tool_gateway",
        actionRequestId: actionRequestIds[0],
        tool: "mcp.app-gallery-plain-1234:markthreadasdone",
        risk: "destructive",
      };
      await db.insert(approvals).values({
        id: forgedApprovalId,
        companyId,
        type: "request_board_approval",
        payload: forgedPayload,
      });

      // 1. Non-tool approvals: 0 DB statements
      const nonToolBefore = meter.read();
      await hydrateToolActionApprovals(db, [
        {
          id: randomUUID(),
          companyId,
          type: "hire_agent",
          payload: { name: "Builder" },
        },
      ]);
      const nonToolAfter = meter.read();
      expect(nonToolAfter.statements - nonToolBefore.statements).toBe(0);

      // 2. N tool approvals + 1 forged approval: constant 2 statements in 1 concurrent wave
      const batchBefore = meter.read();
      const hydrated = await hydrateToolActionApprovals(db, [
        ...seededApprovals,
        {
          id: forgedApprovalId,
          companyId,
          type: "request_board_approval",
          payload: forgedPayload,
        },
      ]);
      const batchAfter = meter.read();

      expect(batchAfter.statements - batchBefore.statements).toBe(2);
      expect(batchAfter.waits - batchBefore.waits).toBe(1);

      expect(hydrated[0]?.payload.targetLabel).toBe("Customer thread #1");
      expect(hydrated[1]?.payload.targetLabel).toBe("Customer thread #2");
      expect(hydrated[2]?.payload.targetLabel).toBe("Customer thread #3");
      expect(hydrated[0]?.payload.issueTitle).toBe("Triage Plain support queue");

      // Forged approval must NOT receive actionRequestIds[0]'s private content
      expect(hydrated[3]?.payload.targetLabel).toBeUndefined();
      expect(hydrated[3]?.payload.previewMarkdown).toBeUndefined();
    });
  },
);
