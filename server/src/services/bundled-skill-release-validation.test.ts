import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, companySkills, companySkillVersions, createDb } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "../__tests__/helpers/database-statement-meter.js";
import { verifyExistingBundledSkillReleases } from "./bundled-skill-release-validation.js";

const support = await getEmbeddedPostgresTestSupport();
const hashInventory = (files: Array<{ path: string; content: string }>) => createHash("sha256")
  .update(JSON.stringify(files.map(file => [file.path, file.content]))).digest("hex");

(support.supported ? describe : describe.skip)("bundled release validation at synchronization", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("bundled-release-validation-");
    db = createDb(temporary.connectionString);
  }, 30_000);
  afterAll(async () => { await db?.$client.end(); await temporary?.cleanup(); });

  async function seed(content = "saved release content") {
    const companyId = randomUUID(), skillId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Release validation", issuePrefix: companyId.slice(0, 8) });
    await db.insert(companySkills).values({ id: skillId, companyId, key: "fixture/release", slug: "release",
      name: "Release", markdown: "# Release", sourceType: "local_path" });
    const files = [{ path: "SKILL.md", kind: "skill" as const, content }];
    const [version] = await db.insert(companySkillVersions).values({ companyId, companySkillId: skillId,
      revisionNumber: 1, releaseId: "release-1", fileInventory: files }).returning();
    const expectedInventoryHash = hashInventory(files);
    const validateInventory = vi.fn((row: typeof companySkillVersions.$inferSelect) => {
      if (hashInventory(row.fileInventory) !== expectedInventoryHash) throw new Error("snapshot mismatch");
    });
    return { version: version!, input: { db, companyId, skillId, releaseId: "release-1", validateInventory } };
  }

  async function verifyExistingBundledSkillRelease(input: Parameters<typeof verifyExistingBundledSkillReleases>[0]["releases"][number]
    & { db: typeof db; companyId: string; skillId: string }) {
    return (await verifyExistingBundledSkillReleases({ ...input, releases: [input] })).has(input.releaseId);
  }

  it("validates only within current company, skill and release bindings", async () => {
    const f = await seed();
    expect(await verifyExistingBundledSkillRelease(f.input)).toBe(true);
    expect(f.input.validateInventory).toHaveBeenCalledTimes(1);
    expect(await verifyExistingBundledSkillRelease({ ...f.input, companyId: randomUUID() })).toBe(false);
    expect(await verifyExistingBundledSkillRelease({ ...f.input, skillId: randomUUID() })).toBe(false);
    expect(await verifyExistingBundledSkillRelease({ ...f.input, releaseId: "other-release" })).toBe(false);
    expect(f.input.validateInventory).toHaveBeenCalledTimes(1);
    expect(await verifyExistingBundledSkillRelease(f.input)).toBe(true);
  });

  it("revalidates when the expected on-disk inventory changes without poisoning valid proof", async () => {
    const f = await seed();
    await verifyExistingBundledSkillRelease(f.input);
    const changedHash = hashInventory([{ path: "SKILL.md", content: "new on-disk content" }]);
    const validateChanged = vi.fn((row: typeof companySkillVersions.$inferSelect) => {
      if (hashInventory(row.fileInventory) !== changedHash) throw new Error("snapshot mismatch");
    });
    await expect(verifyExistingBundledSkillRelease({ ...f.input,
      validateInventory: validateChanged })).rejects.toThrow("snapshot mismatch");
    expect(validateChanged).toHaveBeenCalledOnce();
    expect(await verifyExistingBundledSkillRelease(f.input)).toBe(true);
    expect(f.input.validateInventory).toHaveBeenCalledTimes(2);
  });

  it("rechecks current content after a change overlaps an earlier validation", async () => {
    const f = await seed();
    let entered!: () => void, release!: () => void;
    const validating = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const first = verifyExistingBundledSkillRelease({ ...f.input, validateInventory: async row => {
      f.input.validateInventory(row);
      entered();
      await held;
    } });
    await validating;
    try {
      await db.update(companySkillVersions).set({ fileInventory: [{ path: "SKILL.md", kind: "skill", content: "changed" }] })
        .where(and(eq(companySkillVersions.companyId, f.input.companyId), eq(companySkillVersions.id, f.version.id)));
    } finally { release(); }
    expect(await first).toBe(true);
    await expect(verifyExistingBundledSkillRelease(f.input)).rejects.toThrow("snapshot mismatch");
    expect(f.input.validateInventory).toHaveBeenCalledTimes(2);
  });

  it("does not accept a deleted row from earlier proof", async () => {
    const f = await seed();
    await verifyExistingBundledSkillRelease(f.input);
    await db.delete(companySkillVersions).where(eq(companySkillVersions.id, f.version.id));
    expect(await verifyExistingBundledSkillRelease(f.input)).toBe(false);
    expect(f.input.validateInventory).toHaveBeenCalledOnce();
  });

  it("verifies multiple releases in one batch and reports missing ones", async () => {
    const f = await seed();
    const secondFiles = [{ path: "SKILL.md", kind: "skill" as const, content: "second release content" }];
    const secondHash = hashInventory(secondFiles);
    await db.insert(companySkillVersions).values({
      companyId: f.input.companyId,
      companySkillId: f.input.skillId,
      revisionNumber: 2,
      releaseId: "release-2",
      fileInventory: secondFiles,
    });
    const validateSecond = vi.fn((row: typeof companySkillVersions.$inferSelect) => {
      if (hashInventory(row.fileInventory) !== secondHash) throw new Error("snapshot mismatch");
    });
    const missing = vi.fn();
    const statements = meterDatabaseStatements(db, temporary.connectionString);
    try {
      statements.startLog();
      const verified = await verifyExistingBundledSkillReleases({
        db,
        companyId: f.input.companyId,
        skillId: f.input.skillId,
        releases: [
          f.input,
          { releaseId: "release-2", validateInventory: validateSecond },
          { releaseId: "release-missing", validateInventory: missing },
        ],
      });
      expect(statements.stopLog()).toHaveLength(1);
      expect([...verified].sort()).toEqual(["release-1", "release-2"]);
      expect(f.input.validateInventory).toHaveBeenCalledOnce();
      expect(validateSecond).toHaveBeenCalledOnce();
      expect(missing).not.toHaveBeenCalled();
    } finally {
      statements.uninstall();
    }
  });
});
