import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issueThreadInteractions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { readPendingGovernedWaitInteraction } from "./native-session-executor.js";

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("pending governed wait interaction", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("pending-governed-wait-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Governed wait", defaultResponsibleUserId: "board",
      issuePrefix: `G${companyId.replaceAll("-", "")}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Native", role: "general",
      adapterType: "paperclip_runner", status: "running" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Chat", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId,
      runtimeMode: "native", status: "running", responsibleUserId: "board", contextSnapshot: { issueId } });
    return { companyId, agentId, issueId, runId, continuingInteractionIds: [] as string[] };
  }

  async function addConnectionCard(f: Awaited<ReturnType<typeof seed>>) {
    const [card] = await db.insert(issueThreadInteractions).values({
      companyId: f.companyId, issueId: f.issueId, sourceRunId: f.runId, createdByAgentId: f.agentId,
      kind: "connection_intent", status: "pending", effectiveResolverPolicy: "human_only",
      continuationPolicy: "wake_assignee", title: "Connect AWS",
      payload: { version: 1, serviceSlug: "aws", serviceName: "AWS", requestingAgentId: f.agentId,
        requestingAgentName: "Native", phase: "requested" },
    }).returning();
    return card;
  }

  it("lets the turn continue after a connection card so the agent can still reply", async () => {
    const f = await seed();
    const card = await addConnectionCard(f);
    // The eager check on the card tool's result must not park the turn.
    expect(await readPendingGovernedWaitInteraction(db, { ...f, midTurn: true })).toBeNull();
    // When the provider stops without its own result, the card still parks the turn.
    expect(await readPendingGovernedWaitInteraction(db, { ...f, midTurn: false }))
      .toMatchObject({ id: card.id, title: "Connect AWS" });
  });

  it("still parks immediately on a question card", async () => {
    const f = await seed();
    await addConnectionCard(f);
    const [question] = await db.insert(issueThreadInteractions).values({
      companyId: f.companyId, issueId: f.issueId, sourceRunId: f.runId, createdByAgentId: f.agentId,
      kind: "ask_user_questions", status: "pending", effectiveResolverPolicy: "human_only",
      continuationPolicy: "wake_assignee", title: "Choose a region",
      payload: { version: 1, questions: [{ id: "region", prompt: "Which region?", selectionMode: "single",
        options: [{ id: "us", label: "US" }] }] },
    }).returning();
    expect(await readPendingGovernedWaitInteraction(db, { ...f, midTurn: true })).toMatchObject({ id: question.id });
  });
});
