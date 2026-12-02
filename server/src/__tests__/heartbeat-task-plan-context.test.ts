import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, documentRevisions, documents, heartbeatRuns, issueDocuments, issues } from "@paperclipai/db";
import { registerServerAdapter, unregisterServerAdapter, type AdapterExecutionContext } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { documentService } from "../services/documents.js";
import { buildLowTrustSourceTrust, LOW_TRUST_QUARANTINED_BODY } from "../services/source-trust.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping heartbeat task plan context tests: ${support.reason}`);

describePostgres("heartbeat task plan context on resumed turns", () => {
  const adapterType = "task_context_test";
  const captured = new Map<string, AdapterExecutionContext>();
  const inspectPreparation = new Map<string, () => void>();
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("heartbeat-task-plan-context-");
    db = createDb(temporary.connectionString);
    await db.insert(authUsers).values({ id: "context-user", name: "Context user", email: "context-user@example.test",
      createdAt: new Date(), updatedAt: new Date() });
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType,
      supportsLocalAgentJwt: false,
      execute: async (input) => {
        inspectPreparation.get(input.agent.id)?.();
        captured.set(input.runId, input);
        return { exitCode: 0, signal: null, timedOut: false, sessionId: "context-session", resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 30_000);

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Task context fixture", issuePrefix: `T${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "context-user",
      membershipRole: "member", status: "active" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Context reader", adapterType, status: "idle" });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Task context fixture", description: "Assignment description canary",
      status: "todo", assigneeAgentId: agentId, responsibleUserId: "context-user", issueNumber: 1,
    });
    return { companyId, agentId, issueId };
  }

  async function execute(f: Awaited<ReturnType<typeof seed>>, context: Record<string, unknown>) {
    const run = await heartbeat.wakeup(f.agentId, {
      source: "on_demand", triggerDetail: "manual", reason: "issue_assigned",
      payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId, ...context },
    });
    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const finished = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id)).then(rows => rows[0]);
    expect(finished?.status, finished?.error ?? undefined).toBe("succeeded");
    expect(captured.has(run!.id)).toBe(true);
    return captured.get(run!.id)!;
  }

  it("sends the plan body on fresh attempts and only the exact revision pointer on resumed turns", async () => {
    const f = await seed();
    const documentId = randomUUID(), revisionId = randomUUID();
    const body = "Plan body canary with acceptance criteria";
    await db.insert(documents).values({ id: documentId, companyId: f.companyId, latestBody: body, latestRevisionId: revisionId });
    await db.insert(documentRevisions).values({ id: revisionId, documentId, companyId: f.companyId, revisionNumber: 3, body });
    await db.insert(issueDocuments).values({ companyId: f.companyId, issueId: f.issueId, documentId, key: "plan" });
    const { context } = await execute(f, {});
    const pointer = `Task plan document ${documentId}, revision 3 (${revisionId}):`;
    for (const key of ["paperclipTaskMarkdown", "paperclipTaskMarkdownAssignment"]) {
      expect(context[key]).toContain(pointer);
      expect(context[key]).toContain(body);
    }
    for (const key of ["paperclipTaskMarkdownCompact", "paperclipTaskMarkdownAssignmentCompact"]) {
      expect(context[key]).toContain(pointer);
      expect(context[key]).toContain(`/api/issues/${f.issueId}/documents/plan`);
      expect(context[key]).not.toContain(body);
    }
  });

  it("keeps the withheld-body notice instead of a read instruction for a quarantined plan on resumed turns", async () => {
    const f = await seed();
    await documentService(db).upsertIssueDocument({
      issueId: f.issueId, key: "plan", format: "markdown",
      body: "QUARANTINED plan canary", sourceTrust: buildLowTrustSourceTrust({ issueId: f.issueId }),
    });
    const { context } = await execute(f, {});
    for (const key of ["paperclipTaskMarkdown", "paperclipTaskMarkdownAssignment", "paperclipTaskMarkdownCompact", "paperclipTaskMarkdownAssignmentCompact"]) {
      expect(context[key]).toContain(LOW_TRUST_QUARANTINED_BODY);
      expect(context[key]).not.toContain("QUARANTINED plan canary");
      expect(context[key]).not.toContain("If this exact revision is not already in the resumed session");
    }
  });

});
