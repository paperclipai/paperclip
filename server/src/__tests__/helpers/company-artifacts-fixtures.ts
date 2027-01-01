import { Readable } from "node:stream";
import { vi } from "vitest";
import {
  agents,
  assets,
  companies,
  documents,
  issueAttachments,
  issueDocuments,
  issues,
  projects,
  type Db,
} from "@paperclipai/db";
import type { StorageService } from "../../storage/types.js";

export function createArtifactsTestStorageService(files: Record<string, Buffer> = {}): StorageService {
  return {
    provider: "local_disk",
    putFile: vi.fn(),
    getObject: vi.fn(async (_companyId, objectKey, options) => {
      const body = files[objectKey] ?? Buffer.alloc(0);
      const range = options?.range;
      const ranged = range ? body.subarray(range.start, range.end + 1) : body;
      return {
        stream: Readable.from(ranged),
        contentType: "text/plain",
        contentLength: ranged.length,
      };
    }),
    headObject: vi.fn(),
    deleteObject: vi.fn(),
  };
}

export async function seedArtifactPreviewTreeFixture(db: Db, rootCount = 15) {
  const companyId = "31111111-1111-4111-8111-111111111111";
  const agentId = "32222222-2222-4222-8222-222222222222";
  const projectId = "33333333-3333-4333-8333-333333333333";

  await db.insert(companies).values({
    id: companyId,
    name: "Paperclip",
    issuePrefix: "PAP",
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({ id: agentId, companyId, name: "Coder", role: "engineer" });
  await db.insert(projects).values({ id: projectId, companyId, name: "Core", status: "in_progress" });

  const baseMs = Date.parse("2026-03-01T00:00:00.000Z");
  const files: Record<string, Buffer> = {};
  const issueRows: Array<typeof issues.$inferInsert> = [];
  const assetRows: Array<typeof assets.$inferInsert> = [];
  const attachmentRows: Array<typeof issueAttachments.$inferInsert> = [];
  const docRows: Array<typeof documents.$inferInsert> = [];
  const issueDocRows: Array<typeof issueDocuments.$inferInsert> = [];
  const rootIds: string[] = [];
  const grandchildIds: string[] = [];

  for (let i = 0; i < rootCount; i += 1) {
    const hex = String(i + 1).padStart(4, "0");
    const rootId = `40000000-0000-4000-8000-00000000${hex}`;
    const childId = `41000000-0000-4000-8000-00000000${hex}`;
    const grandchildId = `42000000-0000-4000-8000-00000000${hex}`;
    rootIds.push(rootId);
    grandchildIds.push(grandchildId);

    issueRows.push(
      { id: rootId, companyId, projectId, identifier: `PAP-${i * 3 + 1}`, title: `Root ${i + 1}`, status: "done", priority: "medium" },
      { id: childId, companyId, projectId, parentId: rootId, identifier: `PAP-${i * 3 + 2}`, title: `Child ${i + 1}`, status: "done", priority: "medium" },
      { id: grandchildId, companyId, projectId, parentId: childId, identifier: `PAP-${i * 3 + 3}`, title: `Grandchild ${i + 1}`, status: "done", priority: "medium" },
    );

    const assetId = `43000000-0000-4000-8000-00000000${hex}`;
    const attachmentId = `44000000-0000-4000-8000-00000000${hex}`;
    const objectKey = `tree-note-${i + 1}.txt`;
    files[objectKey] = Buffer.from(`Text body for tree ${i + 1}`);
    assetRows.push({
      id: assetId,
      companyId,
      provider: "local_disk",
      objectKey,
      contentType: "text/plain",
      byteSize: files[objectKey]!.length,
      sha256: `sha-tree-${i + 1}`,
      originalFilename: objectKey,
      createdByAgentId: agentId,
    });
    attachmentRows.push({
      id: attachmentId,
      companyId,
      issueId: grandchildId,
      assetId,
      updatedAt: new Date(baseMs + i * 120_000),
    });

    const docId = `45000000-0000-4000-8000-00000000${hex}`;
    docRows.push({
      id: docId,
      companyId,
      title: `Doc ${i + 1}`,
      latestBody: `# Report ${i + 1}\n\nSummary body for document ${i + 1}.`,
      createdByAgentId: agentId,
      updatedAt: new Date(baseMs + i * 120_000 + 60_000),
    });
    issueDocRows.push({
      companyId,
      issueId: childId,
      documentId: docId,
      key: `report-${i + 1}`,
      updatedAt: new Date(baseMs + i * 120_000 + 60_000),
    });
  }

  await db.insert(issues).values(issueRows);
  await db.insert(assets).values(assetRows);
  await db.insert(issueAttachments).values(attachmentRows);
  await db.insert(documents).values(docRows);
  await db.insert(issueDocuments).values(issueDocRows);

  return { companyId, files, rootIds, grandchildIds };
}
