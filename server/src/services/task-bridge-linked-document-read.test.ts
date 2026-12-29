import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  issueRelations,
  issues,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { authorizationService } from "./authorization.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbedded = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbedded("task_bridge linked document reads", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("task-bridge-linked-doc-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("allows read-only document access for directly linked issues while preserving write and privacy boundaries", async () => {
    const [company] = await db.insert(companies).values({ name: "TB Co", issuePrefix: "TBC" }).returning();
    const [otherCompany] = await db.insert(companies).values({ name: "Other Co", issuePrefix: "OTH" }).returning();
    const [openProject] = await db.insert(projects).values({ companyId: company.id, name: "Open", visibility: "open" }).returning();
    const [otherProject] = await db.insert(projects).values({ companyId: company.id, name: "Other", visibility: "open" }).returning();
    const [privateProject] = await db.insert(projects).values({ companyId: company.id, name: "Private", visibility: "private" }).returning();

    const [reviewer] = await db.insert(agents).values({ companyId: company.id, name: "Reviewer", role: "engineer" }).returning();
    const [author] = await db.insert(agents).values({ companyId: company.id, name: "Author", role: "engineer" }).returning();

    const [parent] = await db.insert(issues).values({ companyId: company.id, projectId: openProject.id, title: "Parent", status: "in_progress", identifier: "TBC-1", issueNumber: 1 }).returning();
    const [assigned] = await db.insert(issues).values({ companyId: company.id, projectId: openProject.id, parentId: parent.id, title: "Assigned", status: "todo", assigneeAgentId: reviewer.id, identifier: "TBC-2", issueNumber: 2 }).returning();
    const [sibling] = await db.insert(issues).values({ companyId: company.id, projectId: openProject.id, parentId: parent.id, title: "Sibling", status: "in_review", assigneeAgentId: author.id, identifier: "TBC-3", issueNumber: 3 }).returning();
    const [blocker] = await db.insert(issues).values({ companyId: company.id, projectId: openProject.id, title: "Blocker", status: "done", assigneeAgentId: author.id, identifier: "TBC-4", issueNumber: 4 }).returning();
    await db.insert(issueRelations).values({ companyId: company.id, issueId: blocker.id, relatedIssueId: assigned.id, type: "blocks" });

    const [unrelated] = await db.insert(issues).values({ companyId: company.id, projectId: openProject.id, title: "Unrelated", status: "todo", assigneeAgentId: author.id, identifier: "TBC-5", issueNumber: 5 }).returning();
    const [privateSibling] = await db.insert(issues).values({ companyId: company.id, projectId: openProject.id, parentId: parent.id, title: "Private Sibling", status: "todo", assigneeAgentId: author.id, visibility: "private", identifier: "TBC-6", issueNumber: 6 }).returning();
    const [privProjSibling] = await db.insert(issues).values({ companyId: company.id, projectId: privateProject.id, parentId: parent.id, title: "Private Project Sibling", status: "todo", assigneeAgentId: author.id, identifier: "TBC-7", issueNumber: 7 }).returning();
    const [otherProjSibling] = await db.insert(issues).values({ companyId: company.id, projectId: otherProject.id, parentId: parent.id, title: "Other Project Sibling", status: "todo", assigneeAgentId: author.id, identifier: "TBC-8", issueNumber: 8 }).returning();
    const [cancelledOwn] = await db.insert(issues).values({ companyId: company.id, projectId: openProject.id, title: "Cancelled Own", status: "cancelled", assigneeAgentId: reviewer.id, identifier: "TBC-9", issueNumber: 9 }).returning();
    const [cancelledBlocker] = await db.insert(issues).values({ companyId: company.id, projectId: openProject.id, title: "Cancelled Blocker", status: "done", assigneeAgentId: author.id, identifier: "TBC-10", issueNumber: 10 }).returning();
    await db.insert(issueRelations).values({ companyId: company.id, issueId: cancelledBlocker.id, relatedIssueId: cancelledOwn.id, type: "blocks" });
    const [crossCoIssue] = await db.insert(issues).values({ companyId: otherCompany.id, title: "Cross Co", status: "todo", identifier: "OTH-1", issueNumber: 1 }).returning();

    const actor = {
      type: "agent" as const,
      agentId: reviewer.id,
      companyId: company.id,
      source: "agent_jwt" as const,
      keyId: randomUUID(),
      keyScope: { kind: "task_bridge" as const, projectId: openProject.id },
    };
    const authz = authorizationService(db);
    const check = async (
      action: "issue_document:read" | "issue:read" | "issue:comment" | "issue:mutate",
      target: typeof assigned,
      scope: { projectIds: string[] } | null = null,
    ) =>
      (await authz.decide({
        actor: scope ? { ...actor, keyScope: { kind: "task_bridge" as const, ...scope } } : actor,
        action,
        resource: {
          type: "issue",
          companyId: target.companyId,
          issueId: target.id,
          projectId: target.projectId,
          parentIssueId: target.parentId,
          assigneeAgentId: target.assigneeAgentId,
          status: target.status,
        },
      })).allowed;

    expect(await check("issue_document:read", assigned)).toBe(true);
    expect(await check("issue_document:read", parent)).toBe(true);
    expect(await check("issue_document:read", sibling)).toBe(true);
    expect(await check("issue_document:read", blocker)).toBe(true);

    expect(await check("issue_document:read", unrelated)).toBe(false);
    expect(await check("issue_document:read", privateSibling)).toBe(false);
    expect(await check("issue_document:read", privProjSibling)).toBe(false);
    expect(await check("issue_document:read", otherProjSibling)).toBe(false);
    expect(await check("issue_document:read", cancelledBlocker)).toBe(false);
    expect(await check("issue_document:read", crossCoIssue)).toBe(false);

    // With the project inside the key's bounds, only the privacy check can refuse.
    const bothProjects = { projectIds: [openProject.id, privateProject.id] };
    expect(await check("issue_document:read", sibling, bothProjects)).toBe(true);
    expect(await check("issue_document:read", privProjSibling, bothProjects)).toBe(false);

    expect(await check("issue:read", sibling)).toBe(false);
    expect(await check("issue:comment", sibling)).toBe(false);
    expect(await check("issue:mutate", sibling)).toBe(false);
  });
});
