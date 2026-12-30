import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { agents, companies, createDb, issueRelations, issueThreadInteractions, issues } from "@paperclipai/db";
import { issueService } from "../services/issues.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

it("reports new work while siblings wait without resolving a question or bypassing a dependency", async () => {
  const temporary = await startEmbeddedPostgresTestDatabase("partial-child-");
  const db = createDb(temporary.connectionString);
  try {
    const companyId = randomUUID(), agentId = randomUUID(), parentId = randomUUID();
    const completed = randomUUID(), blocked = randomUUID(), watchdog = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Test", issuePrefix: "PCT", defaultResponsibleUserId: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Owner", role: "engineer", adapterType: "codex_local" });
    const common = { companyId, assigneeAgentId: agentId, responsibleUserId: "owner" };
    await db.insert(issues).values({ ...common, id: parentId, title: "Parent", status: "in_review" });
    await db.insert(issues).values([
      { ...common, id: completed, parentId, title: "Evidence", status: "done" },
      { ...common, id: blocked, parentId, title: "Release", status: "blocked" },
      { ...common, id: watchdog, parentId, title: "Watch", status: "in_progress", originKind: "task_watchdog" },
    ]);
    const question = randomUUID();
    await db.insert(issueThreadInteractions).values({ id: question, companyId, issueId: parentId,
      kind: "ask_user_questions", status: "pending", payload: { version: 1, questions: [] } });
    const svc = issueService(db);
    const report = (issueId = completed) => svc.getWakeableParentAfterChildCompletion(parentId, { issueId, summary: "Evidence" });
    expect(await report()).toMatchObject({ id: parentId, childIssueIds: [completed],
      childIssueSummaries: [{ id: completed, summary: "Evidence" }] });
    expect((await db.select().from(issueThreadInteractions))[0].status).toBe("pending");
    expect(await report(blocked)).toBeNull();
    expect(await svc.getWakeableParentAfterChildCompletion(parentId)).toBeNull();
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, watchdog));
    expect(await report(watchdog)).toBeNull();
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, blocked));
    expect(await report()).toBeNull();
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, blocked));
    await db.update(issueThreadInteractions).set({ kind: "request_confirmation" }).where(eq(issueThreadInteractions.id, question));
    expect(await report()).toBeNull();
    await db.update(issueThreadInteractions).set({ kind: "ask_user_questions" }).where(eq(issueThreadInteractions.id, question));
    await db.insert(issueRelations).values({ companyId, issueId: blocked, relatedIssueId: parentId, type: "blocks" });
    expect(await report()).toBeNull();
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, blocked));
    expect((await report(blocked))?.childIssueIds).toHaveLength(3);
  } finally {
    await db.$client.end({ timeout: 0 });
    await temporary.cleanup();
  }
}, 30000);
