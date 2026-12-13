import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { approvals, companies, createDb, issueThreadInteractions, issues } from "@paperclipai/db";
import { sidebarBadgeService } from "../services/sidebar-badges.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("inbox badge that counts only what needs the user", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-badge-needs-me-");
    db = createDb(temp.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Badge test", issuePrefix: "BDG" });
    await db.insert(approvals).values({ companyId, type: "request_board_approval", status: "pending", payload: {} });
  }, 120_000);
  afterAll(async () => { await temp?.cleanup(); });

  async function task(values: Partial<typeof issues.$inferInsert> = {}) {
    const id = randomUUID();
    await db.insert(issues).values({ id, companyId, title: "Task", status: "todo", ...values });
    return id;
  }
  async function card(issueId: string, values: Partial<typeof issueThreadInteractions.$inferInsert> = {}) {
    await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "ask_user_questions", payload: {} as never, ...values });
  }

  it("counts open tasks assigned to the user or waiting on a card for the user", async () => {
    const svc = sidebarBadgeService(db);
    await task({ assigneeUserId: "alice" });
    await task({ assigneeUserId: "alice", status: "done" });
    await task({ assigneeUserId: "alice", hiddenAt: new Date() });
    await task({ assigneeUserId: "bob" });
    await card(await task(), { addresseeUserId: "alice" });
    await card(await task());
    await card(await task(), { addresseeUserId: "bob" });
    await card(await task(), { kind: "connection_intent" });
    await card(await task(), { status: "answered" });
    await card(await task(), { dismissedAt: new Date() });
    await card(await task({ status: "cancelled" }), { addresseeUserId: "alice" });

    const needsMeIssues = await svc.countIssuesNeedingUser(companyId, "alice");
    expect(needsMeIssues).toBe(3);
    const badges = await svc.get(companyId, { currentUserId: "alice", unreadTouchedIssues: 40, needsMeIssues });
    expect(badges).toMatchObject({ inbox: 1 + needsMeIssues, approvals: 1, joinRequests: 0 });
  });

  it("keeps the full inbox count when the switch is off", async () => {
    const badges = await sidebarBadgeService(db).get(companyId, { currentUserId: "alice", unreadTouchedIssues: 40 });
    expect(badges.inbox).toBe(1 + badges.failedRuns + 40);
  });
});
