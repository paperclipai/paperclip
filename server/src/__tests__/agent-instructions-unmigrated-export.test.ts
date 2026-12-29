import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { agentFileRoots, agentInstructionHeads, agentInstructionRevisions, agents, closeFileStorageDb, companies, createDb } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { agentInstructionsService, resolveManagedInstructionsRoot } from "../services/agent-instructions.js";
import { migrateAgentFiles } from "../services/agent-file-maintenance.js";

const objects = vi.hoisted(() => ({ bytes: new Map<string, Buffer>() }));
vi.mock("../storage/index.js", () => ({ getStorageService: () => ({
  provider: "s3",
  async putFile(input: { companyId: string; namespace: string; body: Readable }) {
    const chunks: Buffer[] = [];
    for await (const chunk of input.body) chunks.push(Buffer.from(chunk));
    const objectKey = `${input.companyId}/${input.namespace}/${randomUUID()}`;
    objects.bytes.set(objectKey, Buffer.concat(chunks));
    return { objectKey };
  },
  async getObject(_companyId: string, objectKey: string) {
    const body = objects.bytes.get(objectKey);
    if (!body) throw new Error("fixture object missing");
    return { stream: Readable.from([body]) };
  },
}) }));

// A server with durable agent files can hold an agent whose legacy files were
// never migrated and are not on this filesystem. Company export must still
// produce a package from the database-saved instructions, without adopting.
describe("exporting an agent whose managed files were not migrated", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string, companyId: string, agentId: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("agent-instructions-unmigrated-export-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => {
    if (db) { await closeFileStorageDb(db, 1); await db.$client.end({ timeout: 1 }); }
    await database?.cleanup();
  });
  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-instructions-unmigrated-export-")));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_DURABLE_AGENT_FILES", "true");
    companyId = randomUUID(); agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Unmigrated export", issuePrefix: randomUUID().slice(0, 8) });
    // The saved root names the replaced volume, and no durable head exists.
    await db.insert(agents).values({ id: agentId, companyId, name: "Writer", adapterConfig: {
      instructionsBundleMode: "managed", instructionsEntryFile: "AGENTS.md",
      instructionsRootPath: `/old-volume/instances/default/companies/${companyId}/agents/${agentId}/instructions`,
    } });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(home, { recursive: true, force: true });
  });

  async function loadAgent() {
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    return agent!;
  }
  async function saveRevision(entryFile: string, content: string) {
    const bytes = Buffer.from(content, "utf8");
    const [revision] = await db.insert(agentInstructionRevisions).values({ companyId, agentId, entryFile,
      contentBase64: bytes.toString("base64"), contentHash: createHash("sha256").update(bytes).digest("hex"),
      byteLength: bytes.length, source: "test" }).returning();
    await db.insert(agentInstructionHeads).values({ companyId, agentId, entryFile, revisionId: revision!.id });
  }
  async function durableHeads() {
    return db.select().from(agentFileRoots).where(and(eq(agentFileRoots.companyId, companyId), eq(agentFileRoots.agentId, agentId)));
  }

  it("keeps ordinary reads fail-closed until the files are migrated", async () => {
    await saveRevision("AGENTS.md", "# Saved policy\n");
    await expect(agentInstructionsService(db).exportFiles(await loadAgent()))
      .rejects.toMatchObject({ status: 503, details: { code: "AGENT_FILES_MIGRATION_REQUIRED" } });
    expect(await durableHeads()).toEqual([]);
  });

  it("exports the saved instruction revisions with a warning", async () => {
    await saveRevision("AGENTS.md", "# Saved policy\n");
    await saveRevision("HEARTBEAT.md", "Check the queue.\n");
    const exported = await agentInstructionsService(db).exportFiles(await loadAgent(), { savedRevisionsWhenFilesUnavailable: true });
    expect(exported.entryFile).toBe("AGENTS.md");
    expect(exported.files).toEqual({ "AGENTS.md": "# Saved policy\n", "HEARTBEAT.md": "Check the queue.\n" });
    expect(exported.warnings).toEqual([expect.stringContaining("Writer")]);
    expect(exported.warnings[0]).toContain("saved instruction revisions");
    // Export is read-only: it neither adopts nor recreates files on this server.
    expect(await durableHeads()).toEqual([]);
    await expect(fs.stat(resolveManagedInstructionsRoot(await loadAgent()))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("names the missing instructions when nothing was saved in the database", async () => {
    const exported = await agentInstructionsService(db).exportFiles(await loadAgent(), { savedRevisionsWhenFilesUnavailable: true });
    expect(exported.entryFile).toBe("AGENTS.md");
    expect(Object.keys(exported.files)).toEqual(["AGENTS.md"]);
    expect(exported.files["AGENTS.md"]).toContain("not available");
    expect(exported.warnings).toEqual([expect.stringContaining("were not exported")]);
    expect(await durableHeads()).toEqual([]);
  });

  it("reports a missing main instruction file per agent and still migrates later agents", async () => {
    objects.bytes.clear();
    const migrationCompanyId = randomUUID();
    const [missingId, readyId, staleId] = [randomUUID(), randomUUID(), randomUUID()].sort();
    await db.insert(companies).values({ id: migrationCompanyId, name: "Migration", issuePrefix: randomUUID().slice(0, 8) });
    const rootFor = (id: string) => resolveManagedInstructionsRoot({ id, companyId: migrationCompanyId, name: "Agent", adapterConfig: {} });
    const missingRoot = rootFor(missingId!), readyRoot = rootFor(readyId!);
    await fs.mkdir(path.join(missingRoot, "notes"), { recursive: true });
    await fs.writeFile(path.join(missingRoot, "notes", "a.md"), "Notes\n");
    await fs.mkdir(readyRoot, { recursive: true });
    await fs.writeFile(path.join(readyRoot, "AGENTS.md"), "# Ready\n");
    await db.insert(agents).values([
      { id: missingId, companyId: migrationCompanyId, name: "Missing", adapterConfig: {
        instructionsBundleMode: "managed", instructionsEntryFile: "AGENTS.md", instructionsRootPath: missingRoot } },
      { id: readyId, companyId: migrationCompanyId, name: "Ready", adapterConfig: {
        instructionsBundleMode: "managed", instructionsEntryFile: "AGENTS.md", instructionsRootPath: readyRoot } },
      { id: staleId, companyId: migrationCompanyId, name: "Stale", adapterConfig: {
        instructionsBundleMode: "managed", instructionsEntryFile: "AGENTS.md",
        instructionsRootPath: `/old-volume/instances/default/companies/${migrationCompanyId}/agents/${staleId}/instructions` } },
    ]);
    const expected = [{ agentId: missingId, state: "legacy_files_missing" }, { agentId: readyId, state: "durable" },
      { agentId: staleId, state: "legacy_files_missing" }];
    const first = await migrateAgentFiles(db, { apply: true, writersStopped: false, companyId: migrationCompanyId });
    expect(first.results).toEqual(expected);
    expect(first.pageReady).toBe(false);
    expect(first.next).toBeNull();
    const heads = await db.select().from(agentFileRoots).where(eq(agentFileRoots.companyId, migrationCompanyId));
    expect(heads.map(head => head.agentId)).toEqual([readyId]);
    expect([...objects.bytes.keys()].some(key => key.includes(missingId!))).toBe(false);
    expect([...objects.bytes.keys()].some(key => key.includes(staleId!))).toBe(false);
    const second = await migrateAgentFiles(db, { apply: true, writersStopped: false, companyId: migrationCompanyId });
    expect(second.results).toEqual(expected);
  });
});
