import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { agentFileRoots, agentInstructionHeads, agentInstructionRevisions, agents, companies, createDb } from "@paperclipai/db";
import { resolveManagedInstructionsRoot } from "../services/agent-instructions.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { assertEphemeralServerData } from "../services/ephemeral-server-contract.js";
import { hasLocalNativeHarnessObligations } from "../services/native-runtime/native-harness-backup-migration.js";
import { volumeFreeControllerStateOwned } from "../services/native-runtime/volume-free-controller-state.js";

vi.mock("../storage/index.js", () => ({ getStorageService: () => ({ provider: "s3" }) }));
vi.mock("../services/native-runtime/native-harness-backup-migration.js", () => ({ hasLocalNativeHarnessObligations: vi.fn() }));
vi.mock("../services/native-runtime/volume-free-controller-state.js", async importOriginal => ({
  ...await importOriginal<typeof import("../services/native-runtime/volume-free-controller-state.js")>(),
  volumeFreeControllerStateOwned: vi.fn(),
}));

let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
beforeAll(async () => { database = await startEmbeddedPostgresTestDatabase("ephemeral-startup-run-state-"); db = createDb(database.connectionString); }, 90_000);
afterAll(async () => { await db?.$client.end({ timeout: 1 }); await database?.cleanup(); });
afterEach(() => { vi.unstubAllEnvs(); vi.mocked(hasLocalNativeHarnessObligations).mockReset(); vi.mocked(volumeFreeControllerStateOwned).mockReset(); });

// Staging, 2026-11-11: a volume-free server died mid-run, leaving leases whose
// harness backup never reached durable storage. Every later start refused with
// this blocker, so the workspace stayed down until someone repaired it by hand.
it("starts a volume-free server over harness backups a volume-free server left unsaved", async () => {
  vi.stubEnv("PAPERCLIP_EPHEMERAL_SERVER", "true"); vi.stubEnv("PAPERCLIP_DURABLE_AGENT_FILES", "true");
  vi.mocked(hasLocalNativeHarnessObligations).mockResolvedValue(true);
  vi.mocked(volumeFreeControllerStateOwned).mockResolvedValue(true);
  await expect(assertEphemeralServerData(db)).resolves.toBeUndefined();
});

it("still refuses configuration that would write new data to the local disk, with the owner marker present", async () => {
  vi.stubEnv("PAPERCLIP_EPHEMERAL_SERVER", "true"); vi.stubEnv("PAPERCLIP_DURABLE_AGENT_FILES", "true");
  vi.mocked(hasLocalNativeHarnessObligations).mockResolvedValue(true);
  vi.mocked(volumeFreeControllerStateOwned).mockResolvedValue(true);
  const companyId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Startup gate", issuePrefix: "SGAT" });
  await db.insert(agents).values({ companyId, name: "Legacy files" });
  try {
    const refusal = assertEphemeralServerData(db);
    await expect(refusal).rejects.toThrow("agent_files_require_migration");
    await expect(refusal).rejects.not.toThrow("native_harness_backups_require_migration");
  } finally {
    await db.delete(agents).where(eq(agents.companyId, companyId));
    await db.delete(companies).where(eq(companies.id, companyId));
  }
});

it("still refuses unsaved harness backups on a filesystem with no volume-free owner marker", async () => {
  vi.stubEnv("PAPERCLIP_EPHEMERAL_SERVER", "true"); vi.stubEnv("PAPERCLIP_DURABLE_AGENT_FILES", "true");
  vi.mocked(hasLocalNativeHarnessObligations).mockResolvedValue(true);
  vi.mocked(volumeFreeControllerStateOwned).mockResolvedValue(false);
  await expect(assertEphemeralServerData(db)).rejects.toThrow("native_harness_backups_require_migration");
});

it("does not consult the owner marker when harness backups are settled", async () => {
  vi.stubEnv("PAPERCLIP_EPHEMERAL_SERVER", "true"); vi.stubEnv("PAPERCLIP_DURABLE_AGENT_FILES", "true");
  vi.mocked(hasLocalNativeHarnessObligations).mockResolvedValue(false);
  await expect(assertEphemeralServerData(db)).resolves.toBeUndefined();
  expect(volumeFreeControllerStateOwned).not.toHaveBeenCalled();
});

// Production, 2026-12-11: headless agents created before their creation path
// committed a durable file root made every later volume-free start refuse.
// They never held files, and an owned volume-free filesystem has no volume.
it("gives headless agents their missing durable file root on a filesystem with the owner marker", async () => {
  vi.stubEnv("PAPERCLIP_EPHEMERAL_SERVER", "true"); vi.stubEnv("PAPERCLIP_DURABLE_AGENT_FILES", "true");
  vi.mocked(hasLocalNativeHarnessObligations).mockResolvedValue(false);
  const companyId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Headless roots", issuePrefix: "HROT" });
  const [headless] = await db.insert(agents).values({ companyId, name: "pc-cli", adapterType: "headless" }).returning();
  try {
    vi.mocked(volumeFreeControllerStateOwned).mockResolvedValue(false);
    await expect(assertEphemeralServerData(db)).rejects.toThrow("agent_files_require_migration");
    expect(await db.select().from(agentFileRoots).where(eq(agentFileRoots.agentId, headless.id))).toEqual([]);

    vi.mocked(volumeFreeControllerStateOwned).mockResolvedValue(true);
    const [legacy] = await db.insert(agents).values({ companyId, name: "Legacy files", adapterType: "process" }).returning();
    await expect(assertEphemeralServerData(db)).rejects.toThrow("agent_files_require_migration");
    expect(await db.select().from(agentFileRoots).where(eq(agentFileRoots.agentId, legacy.id))).toEqual([]);
    await db.delete(agents).where(eq(agents.id, legacy.id));

    await expect(assertEphemeralServerData(db)).resolves.toBeUndefined();
    expect(await db.select({ entries: agentFileRoots.entries }).from(agentFileRoots)
      .where(eq(agentFileRoots.agentId, headless.id))).toEqual([{ entries: [] }]);
  } finally {
    await db.delete(agentFileRoots).where(eq(agentFileRoots.companyId, companyId));
    await db.delete(agents).where(eq(agents.companyId, companyId));
    await db.delete(companies).where(eq(companies.id, companyId));
  }
});

// An agent switched to headless after it saved files can still hold them
// without a root. The owner marker covers only the runner state directory, so
// an empty root over those files would bypass their migration.
it("keeps the migration blocker for a headless agent that may still hold files", async () => {
  vi.stubEnv("PAPERCLIP_EPHEMERAL_SERVER", "true"); vi.stubEnv("PAPERCLIP_DURABLE_AGENT_FILES", "true");
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-headless-files-"));
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.mocked(hasLocalNativeHarnessObligations).mockResolvedValue(false);
  vi.mocked(volumeFreeControllerStateOwned).mockResolvedValue(true);
  const companyId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Headless files", issuePrefix: "HFIL" });
  const rootOf = async (agentId: string) => db.select().from(agentFileRoots).where(eq(agentFileRoots.agentId, agentId));
  try {
    const [configured] = await db.insert(agents).values({ companyId, name: "Saved instructions", adapterType: "headless",
      adapterConfig: { instructionsBundleMode: "managed", instructionsRootPath: "/old-volume/instructions" } }).returning();
    await expect(assertEphemeralServerData(db)).rejects.toThrow("agent_files_require_migration");
    expect(await rootOf(configured.id)).toEqual([]);
    await db.delete(agents).where(eq(agents.id, configured.id));

    const [revised] = await db.insert(agents).values({ companyId, name: "Stored revision", adapterType: "headless" }).returning();
    const [revision] = await db.insert(agentInstructionRevisions).values({ companyId, agentId: revised.id, entryFile: "AGENTS.md",
      contentBase64: Buffer.from("# Saved").toString("base64"), contentHash: "a".repeat(64), byteLength: 7, source: "fixture" }).returning();
    await db.insert(agentInstructionHeads).values({ companyId, agentId: revised.id, entryFile: "AGENTS.md", revisionId: revision.id });
    await expect(assertEphemeralServerData(db)).rejects.toThrow("agent_files_require_migration");
    expect(await rootOf(revised.id)).toEqual([]);
    await db.delete(agents).where(eq(agents.id, revised.id));

    const [local] = await db.insert(agents).values({ companyId, name: "Local files", adapterType: "headless" }).returning();
    const instructions = resolveManagedInstructionsRoot(local);
    expect(instructions.startsWith(home)).toBe(true);
    await fs.mkdir(instructions, { recursive: true });
    await fs.writeFile(path.join(instructions, "AGENTS.md"), "# Local");
    await expect(assertEphemeralServerData(db)).rejects.toThrow("agent_files_require_migration");
    expect(await rootOf(local.id)).toEqual([]);

    // Empty directories hold nothing to adopt.
    await fs.rm(path.join(instructions, "AGENTS.md"));
    await expect(assertEphemeralServerData(db)).resolves.toBeUndefined();
    expect(await rootOf(local.id)).toHaveLength(1);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
    await db.delete(agentFileRoots).where(eq(agentFileRoots.companyId, companyId));
    await db.delete(agents).where(eq(agents.companyId, companyId));
    await db.delete(companies).where(eq(companies.id, companyId));
  }
});
