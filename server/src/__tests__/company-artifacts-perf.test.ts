import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  assets,
  companies,
  createDb,
  documentMemberships,
  documents,
  issueAttachments,
  issueDocuments,
  issues,
  issueWorkProducts,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { companyArtifactsService } from "../services/company-artifacts.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("companyArtifactsService flat-view document body deferral", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-company-artifacts-perf-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(documentMemberships);
    await db.delete(issueWorkProducts);
    await db.delete(issueAttachments);
    await db.delete(assets);
    await db.delete(issueDocuments);
    await db.delete(documents);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("defers documents.latest_body on flat views so non-winning documents never detoast and winning documents hydrate only top-N", async () => {
    const companyId = "91111111-1111-4111-8111-111111111111";
    const agentId = "92222222-2222-4222-8222-222222222222";
    const issueId = "93333333-3333-4333-8333-333333333333";

    await db.insert(companies).values({
      id: companyId,
      name: "PerfCo",
      issuePrefix: "PRF",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Builder",
      role: "engineer",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier: "PRF-1",
      title: "Generate artifacts",
      status: "done",
      priority: "medium",
    });

    // Two older documents with large TOASTable bodies.
    const docIds = [
      "94444444-4444-4444-8444-444444444401",
      "94444444-4444-4444-8444-444444444402",
    ] as const;
    for (let i = 0; i < docIds.length; i += 1) {
      const updatedAt = new Date(`2026-06-0${i + 1}T00:00:00.000Z`);
      await db.insert(documents).values({
        id: docIds[i],
        companyId,
        title: `Doc ${i + 1}`,
        format: "markdown",
        latestBody: `# Doc ${i + 1}\n\nSummary for doc ${i + 1}. ${"payload ".repeat(5_000)}`,
        createdByAgentId: agentId,
        updatedByAgentId: agentId,
        createdAt: updatedAt,
        updatedAt,
      });
      await db.insert(issueDocuments).values({
        companyId,
        issueId,
        documentId: docIds[i],
        key: `report-${i + 1}`,
        createdAt: updatedAt,
        updatedAt,
      });
    }

    // Two newer image attachments that outrank both documents in kind=all limit=2.
    for (let i = 0; i < 2; i += 1) {
      const assetId = `95555555-5555-4555-8555-55555555550${i + 1}`;
      const attachmentId = `96666666-6666-4666-8666-66666666660${i + 1}`;
      const updatedAt = new Date(`2026-06-1${i + 1}T00:00:00.000Z`);
      await db.insert(assets).values({
        id: assetId,
        companyId,
        provider: "local_disk",
        objectKey: `img-${i + 1}.png`,
        contentType: "image/png",
        byteSize: 1024,
        sha256: `sha-${i + 1}`,
        originalFilename: `img-${i + 1}.png`,
        createdByAgentId: agentId,
        createdAt: updatedAt,
        updatedAt,
      });
      await db.insert(issueAttachments).values({
        id: attachmentId,
        companyId,
        issueId,
        assetId,
        createdAt: updatedAt,
        updatedAt,
      });
    }

    const svc = companyArtifactsService(db);
    const statements = meterDatabaseStatements(db, tempDb!.connectionString);
    try {
      // Case 1: kind=all, limit=2 — the 2 newer images win, so 0 documents make the page.
      // Initial issue_documents scan must NOT select latest_body, and 0 hydration queries should run.
      statements.startLog();
      const imagesWin = await svc.list(companyId, { groupBy: "none", kind: "all", limit: 2 });
      const imagesWinLog = statements.stopLog();

      expect(imagesWin.artifacts).toHaveLength(2);
      expect(imagesWin.artifacts.every((artifact) => artifact.source === "attachment")).toBe(true);
      const scanQueries1 = imagesWinLog.filter((entry) => /from\s+"issue_documents"/i.test(entry.sql));
      expect(scanQueries1).toHaveLength(1);
      expect(scanQueries1[0]!.sql).not.toMatch(/latest_body/i);
      const hydrationQueries1 = imagesWinLog.filter((entry) => /from\s+"documents"/i.test(entry.sql));
      expect(hydrationQueries1).toHaveLength(0);

      // Case 2: kind=document, limit=1 — only the newest document wins.
      // Initial scan still avoids latest_body; hydration query fetches only the 1 winning doc with left().
      statements.startLog();
      const docsWin = await svc.list(companyId, { groupBy: "none", kind: "document", limit: 1 });
      const docsWinLog = statements.stopLog();

      expect(docsWin.artifacts).toHaveLength(1);
      expect(docsWin.artifacts[0]?.title).toBe("Doc 2");
      expect(docsWin.artifacts[0]?.previewText).toContain("Doc 2 Summary for doc 2.");
      const scanQueries2 = docsWinLog.filter((entry) => /from\s+"issue_documents"/i.test(entry.sql));
      expect(scanQueries2).toHaveLength(1);
      expect(scanQueries2[0]!.sql).not.toMatch(/latest_body/i);
      const hydrationQueries2 = docsWinLog.filter((entry) => /from\s+"documents"/i.test(entry.sql));
      expect(hydrationQueries2).toHaveLength(1);
      expect(hydrationQueries2[0]!.sql).toMatch(/\bleft\s*\(/i);

      // Verify DB row still intact.
      const [row] = await db.select({ id: documents.id }).from(documents).where(eq(documents.id, docIds[1]));
      expect(row?.id).toBe(docIds[1]);
    } finally {
      statements.uninstall();
    }
  });
});
