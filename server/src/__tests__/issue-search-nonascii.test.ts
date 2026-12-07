import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, issues, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "@paperclipai/db";
import { issueService } from "../services/issues.js";

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("issue list search keeps non-ASCII term case", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const cyrillicId = randomUUID();
  const asciiId = randomUUID();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-search-nonascii-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Non-ASCII search", issuePrefix: "CYR" });
    await db.insert(issues).values({ id: cyrillicId, companyId, title: "Баг: починить сборку", identifier: "CYR-1", status: "todo" });
    await db.insert(issues).values({ id: asciiId, companyId, title: "Bug: fix the build", identifier: "CYR-2", status: "todo" });
  });
  afterAll(async () => { await db.$client.end(); await tempDb?.cleanup(); });

  it("q=Баг: finds the issue whose title starts with that Cyrillic word", async () => {
    const rows = await issueService(db).list(companyId, { q: "Баг:" });
    expect(rows.map((row: { id: string }) => row.id)).toContain(cyrillicId);
  });

  it("ASCII terms still match case-insensitively", async () => {
    const rows = await issueService(db).list(companyId, { q: "bug:" });
    expect(rows.map((row: { id: string }) => row.id)).toContain(asciiId);
  });
});
