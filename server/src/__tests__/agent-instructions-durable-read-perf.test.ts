import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  activityLog,
  agentFileRoots,
  agents,
  authUsers,
  closeFileStorageDb,
  companies,
  companyMemberships,
  createDb,
  fileStorageDb,
  principalPermissionGrants,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { agentFileStore, fileHash } from "../services/agent-file-store.js";
import { getSnapshotDurableGeneration, readDurableAgentFileBytes } from "../services/agent-file-durability.js";
import { agentInstructionRevisionService } from "../services/agent-instruction-revisions.js";
import { agentInstructionsService, resolveManagedInstructionsRoot } from "../services/agent-instructions.js";

const objects = vi.hoisted(() => ({
  bytes: new Map<string, Buffer>(),
  downloads: [] as string[],
  failGetObject: false,
}));

vi.mock("../storage/index.js", () => ({
  getStorageService: () => ({
    provider: "s3",
    async putFile(input: { companyId: string; namespace: string; body: Readable }) {
      const chunks: Buffer[] = [];
      for await (const chunk of input.body) chunks.push(Buffer.from(chunk));
      const objectKey = `${input.companyId}/${input.namespace}/${randomUUID()}`;
      objects.bytes.set(objectKey, Buffer.concat(chunks));
      return { objectKey };
    },
    async getObject(_companyId: string, objectKey: string) {
      if (objects.failGetObject) throw new Error("s3 unavailable");
      const body = objects.bytes.get(objectKey);
      if (!body) throw new Error("fixture object missing");
      objects.downloads.push(objectKey);
      return { stream: Readable.from([body]) };
    },
  }),
}));

describe("agent instructions durable read performance caches and coalescing", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string;
  let companyId: string;
  let agentId: string;
  let userId: string;
  let root: string;
  const entryFile = "AGENTS.md";
  const board = () => ({ type: "board" as const, userId, source: "session" as const });

  async function captureQueries<T>(fn: () => Promise<T>): Promise<{ result: T; queries: string[] }> {
    const queries: string[] = [];
    const primaryClient = db.$client;
    const storageClient = fileStorageDb(db).$client;
    const prevPrimary = primaryClient.options.debug;
    const prevStorage = storageClient.options.debug;
    const record = (_connection: unknown, query: string) => {
      queries.push(query);
    };
    primaryClient.options.debug = record;
    storageClient.options.debug = record;
    try {
      const result = await fn();
      return { result, queries };
    } finally {
      primaryClient.options.debug = prevPrimary;
      storageClient.options.debug = prevStorage;
    }
  }

  async function loseLocalProjection() {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(path.join(path.dirname(root), "file-sync", "durable-generation"), { force: true });
  }

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("agent-inst-perf-");
    db = createDb(database.connectionString);
  }, 90_000);

  afterAll(async () => {
    if (db) {
      await closeFileStorageDb(db, 1);
      await db.$client.end({ timeout: 1 });
    }
    await database?.cleanup();
  });

  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-inst-perf-")));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_DURABLE_AGENT_FILES", "true");
    objects.bytes.clear();
    objects.downloads.length = 0;
    objects.failGetObject = false;

    companyId = randomUUID();
    agentId = randomUUID();
    userId = randomUUID();
    root = resolveManagedInstructionsRoot({ id: agentId, companyId, name: "Codie", adapterConfig: {} });

    await db.insert(companies).values({ id: companyId, name: "Perf Co", issuePrefix: randomUUID().slice(0, 8) });
    await db.insert(authUsers).values({
      id: userId,
      name: "Editor",
      email: `${userId}@example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Codie",
      adapterConfig: { instructionsBundleMode: "managed", instructionsRootPath: root, instructionsEntryFile: entryFile },
    });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: userId, membershipRole: "operator" },
      { companyId, principalType: "agent", principalId: agentId, membershipRole: "member" },
    ]);
    await db.insert(principalPermissionGrants).values({
      companyId,
      principalType: "user",
      principalId: userId,
      permissionKey: "agents:configure",
      scope: { agentIds: [agentId] },
    });

    await fs.mkdir(root, { recursive: true });
    const entryBytes = Buffer.from("# Identity\nYou are Codie.\n");
    await fs.writeFile(path.join(root, entryFile), entryBytes);
    const store = agentFileStore(db);
    await store.write({ companyId, agentId, path: "docs/TOOLS.md", bytes: Buffer.from("## Tools\n"), baseHash: null }, board());
    await db.insert(activityLog).values({
      companyId,
      actorType: "user",
      actorId: userId,
      action: "agent.instructions_file_updated",
      entityType: "agent",
      entityId: agentId,
      details: { path: entryFile, contentHash: fileHash(entryBytes), created: true },
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(home, { recursive: true, force: true });
  });

  it("coalesces concurrent cold getBundle + readFile root queries and serves warm repeats from byte and date caches", async () => {
    const instructions = agentInstructionsService(db);
    const [agentRow] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
    expect(agentRow).toBeDefined();

    await loseLocalProjection();
    objects.downloads.length = 0;

    // 1. Concurrent cold getBundle + readFile("AGENTS.md") coalesce the joined root read to 1 query.
    const { result: [bundle, firstFile], queries: firstQueries } = await captureQueries(() =>
      Promise.all([
        instructions.getBundle(agentRow!),
        instructions.readFile(agentRow!, entryFile),
      ]),
    );
    expect(bundle.files.some((f) => f.path === entryFile)).toBe(true);
    expect(firstFile.content).toBe("# Identity\nYou are Codie.\n");
    expect(firstFile.createdAt).toBeTruthy();
    expect(objects.downloads).toHaveLength(1);
    expect(firstQueries.filter((q) => /agent_file_roots/i.test(q))).toHaveLength(1);
    expect(firstQueries.filter((q) => /activity_log/i.test(q))).toHaveLength(1);

    // 2. Subsequent cold read of the same unchanged file hits BOTH the byte cache (0 S3 downloads)
    // and the managed file dates cache (0 activity_log scans).
    objects.downloads.length = 0;
    const { result: secondFile, queries: secondQueries } = await captureQueries(() =>
      instructions.readFile(agentRow!, entryFile),
    );
    expect(secondFile).toEqual(firstFile);
    expect(objects.downloads).toHaveLength(0);
    expect(secondQueries.filter((q) => /activity_log/i.test(q))).toHaveLength(0);
    expect(secondQueries.filter((q) => /agent_file_roots/i.test(q))).toHaveLength(1);

    // 3. Updating a file produces a new sha256 -> clean miss on byte cache and date cache.
    const updatedBytes = Buffer.from("## Tools v2\n");
    const store = agentFileStore(db);
    await store.write(
      {
        companyId,
        agentId,
        path: "docs/TOOLS.md",
        bytes: updatedBytes,
        baseHash: fileHash(Buffer.from("## Tools\n")),
      },
      board(),
    );
    await loseLocalProjection();
    objects.downloads.length = 0;

    const { result: updatedFile, queries: updatedQueries } = await captureQueries(() =>
      instructions.readFile(agentRow!, "docs/TOOLS.md"),
    );
    expect(updatedFile.content).toBe("## Tools v2\n");
    expect(objects.downloads).toHaveLength(1);
    expect(updatedQueries.filter((q) => /activity_log/i.test(q))).toHaveLength(1);

    // 4. Reverting docs/TOOLS.md back to its original bytes advances head.generation,
    // so the file-date cache misses and queries activity_log for the new save timestamp.
    const revertedBytes = Buffer.from("## Tools\n");
    await store.write(
      {
        companyId,
        agentId,
        path: "docs/TOOLS.md",
        bytes: revertedBytes,
        baseHash: fileHash(updatedBytes),
      },
      board(),
    );
    const revertedAt = new Date(Date.now() + 60_000);
    await db.insert(activityLog).values({
      companyId,
      actorType: "user",
      actorId: userId,
      action: "agent.files_updated",
      entityType: "agent",
      entityId: agentId,
      details: { path: "docs/TOOLS.md", contentHash: fileHash(revertedBytes) },
      createdAt: revertedAt,
    });
    await loseLocalProjection();
    const { result: revertedFile, queries: revertedQueries } = await captureQueries(() =>
      instructions.readFile(agentRow!, "docs/TOOLS.md"),
    );
    expect(revertedFile.content).toBe("## Tools\n");
    expect(revertedFile.updatedAt).toBe(revertedAt.toISOString());
    expect(revertedQueries.filter((q) => /activity_log/i.test(q))).toHaveLength(1);
  });

  it("caches files up to 1 MiB, skips byte caching above 1 MiB, and isolates cached buffers from caller mutation", async () => {
    const smallBytes = Buffer.from("immutable durable bytes");
    const smallKey = `${companyId}/agent-files/${agentId}/small-${randomUUID()}`;
    const smallSha = createHash("sha256").update(smallBytes).digest("hex");
    objects.bytes.set(smallKey, smallBytes);

    const smallEntry = {
      path: "small.txt",
      kind: "file" as const,
      mode: 0o644,
      size: smallBytes.length,
      sha256: smallSha,
      objectKey: smallKey,
    };

    objects.downloads.length = 0;
    const firstSmall = await readDurableAgentFileBytes({ companyId }, smallEntry);
    firstSmall[0] = 0x58; // mutate caller's buffer
    const secondSmall = await readDurableAgentFileBytes({ companyId }, smallEntry);
    expect(secondSmall.toString("utf8")).toBe("immutable durable bytes");
    expect(objects.downloads).toHaveLength(1);

    const mediumBytes = Buffer.alloc(600 * 1024, "m");
    const mediumKey = `${companyId}/agent-files/${agentId}/medium-${randomUUID()}`;
    const mediumSha = createHash("sha256").update(mediumBytes).digest("hex");
    objects.bytes.set(mediumKey, mediumBytes);

    const mediumEntry = {
      path: "medium.md",
      kind: "file" as const,
      mode: 0o644,
      size: mediumBytes.length,
      sha256: mediumSha,
      objectKey: mediumKey,
    };

    objects.downloads.length = 0;
    await readDurableAgentFileBytes({ companyId }, mediumEntry);
    await readDurableAgentFileBytes({ companyId }, mediumEntry);
    expect(objects.downloads).toHaveLength(1);

    const largeBytes = Buffer.alloc(1024 * 1024 + 8 * 1024, "a");
    const largeKey = `${companyId}/agent-files/${agentId}/large-${randomUUID()}`;
    const largeSha = createHash("sha256").update(largeBytes).digest("hex");
    objects.bytes.set(largeKey, largeBytes);

    const largeEntry = {
      path: "large.bin",
      kind: "file" as const,
      mode: 0o644,
      size: largeBytes.length,
      sha256: largeSha,
      objectKey: largeKey,
    };

    objects.downloads.length = 0;
    await readDurableAgentFileBytes({ companyId }, largeEntry);
    await readDurableAgentFileBytes({ companyId }, largeEntry);
    expect(objects.downloads).toHaveLength(2);
  });

  it("serves warm and cold managed getBundle from durable head with exact persisted binary flags and zero disk reads", async () => {
    const store = agentFileStore(db);
    await store.write({ companyId, agentId, path: "notes.bin", bytes: Buffer.from("plain utf8 text\n"), baseHash: null }, board());
    await store.write({ companyId, agentId, path: "corrupt.md", bytes: Buffer.from([0x23, 0x00, 0x62, 0x69, 0x6e]), baseHash: null }, board());

    const instructions = agentInstructionsService(db);
    const [agentRow] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
    expect(agentRow).toBeDefined();

    const readdirSpy = vi.spyOn(fs, "readdir");
    const openSpy = vi.spyOn(fs, "open");
    try {
      const { result: warmBundle, queries: warmQueries } = await captureQueries(() => instructions.getBundle(agentRow!));
      expect(warmBundle.files.map((f) => f.path)).toEqual([entryFile, "corrupt.md", "docs/TOOLS.md", "notes.bin"]);
      expect(warmBundle.files.find((f) => f.path === "notes.bin")).toMatchObject({ binary: false, editable: true });
      expect(warmBundle.files.find((f) => f.path === "corrupt.md")).toMatchObject({ binary: true, editable: false });
      expect(warmQueries.filter((q) => /agent_file_roots/i.test(q))).toHaveLength(1);
      expect(readdirSpy).not.toHaveBeenCalled();
      expect(openSpy).not.toHaveBeenCalled();

      await loseLocalProjection();
      objects.downloads.length = 0;
      const { result: coldBundle } = await captureQueries(() => instructions.getBundle(agentRow!));
      expect(coldBundle).toEqual(warmBundle);
      expect(objects.downloads).toEqual([]);
      expect(readdirSpy).not.toHaveBeenCalled();
      expect(openSpy).not.toHaveBeenCalled();

      const textBinDetail = await instructions.readFile(agentRow!, "notes.bin");
      const corruptMdDetail = await instructions.readFile(agentRow!, "corrupt.md");
      expect(textBinDetail).toMatchObject({ binary: false, editable: true, content: "plain utf8 text\n" });
      expect(corruptMdDetail).toMatchObject({ binary: true, editable: false, content: "" });

      const [beforeLegacy] = await db.select().from(agentFileRoots)
        .where(and(eq(agentFileRoots.companyId, companyId), eq(agentFileRoots.agentId, agentId)));
      const strippedEntries = beforeLegacy!.entries.map((entry) => {
        if (entry.kind !== "file") return entry;
        const { binary: _binary, ...legacy } = entry;
        return legacy;
      });
      await db.update(agentFileRoots)
        .set({ entries: strippedEntries })
        .where(and(eq(agentFileRoots.companyId, companyId), eq(agentFileRoots.agentId, agentId)));

      const { result: healedBundle, queries: healQueries } = await captureQueries(() => instructions.getBundle(agentRow!));
      expect(healedBundle).toEqual(warmBundle);
      expect(healQueries.some((q) => /update\s+"agent_file_roots"/i.test(q))).toBe(true);
      const [afterHeal] = await db.select().from(agentFileRoots)
        .where(and(eq(agentFileRoots.companyId, companyId), eq(agentFileRoots.agentId, agentId)));
      expect(afterHeal!.generation).toBe(beforeLegacy!.generation);
      expect(afterHeal!.entries.every((e) => e.kind !== "file" || typeof e.binary === "boolean")).toBe(true);

      objects.downloads.length = 0;
      const { result: repeatHealedBundle, queries: repeatHealQueries } = await captureQueries(() => instructions.getBundle(agentRow!));
      expect(repeatHealedBundle).toEqual(warmBundle);
      expect(objects.downloads).toEqual([]);
      expect(repeatHealQueries.some((q) => /update\s+"agent_file_roots"/i.test(q))).toBe(false);

      await store.write({ companyId, agentId, path: "outage-text.bin", bytes: Buffer.from("outage safe text\n"), baseHash: null }, board());
      await store.write({ companyId, agentId, path: "outage-bin.md", bytes: Buffer.from([0x21, 0x00, 0x78]), baseHash: null }, board());
      const [outageHead] = await db.select().from(agentFileRoots)
        .where(and(eq(agentFileRoots.companyId, companyId), eq(agentFileRoots.agentId, agentId)));
      const outageStripped = outageHead!.entries.map((entry) => {
        if (entry.kind !== "file") return entry;
        const { binary: _binary, ...legacy } = entry;
        return legacy;
      });
      await db.update(agentFileRoots)
        .set({ entries: outageStripped })
        .where(and(eq(agentFileRoots.companyId, companyId), eq(agentFileRoots.agentId, agentId)));

      objects.failGetObject = true;
      try {
        const warmDuringOutage = await instructions.getBundle(agentRow!);
        expect(warmDuringOutage.files.find((f) => f.path === "outage-text.bin")).toMatchObject({ binary: false, editable: true });
        expect(warmDuringOutage.files.find((f) => f.path === "outage-bin.md")).toMatchObject({ binary: true, editable: false });
        const [healedFromLocal] = await db.select().from(agentFileRoots)
          .where(and(eq(agentFileRoots.companyId, companyId), eq(agentFileRoots.agentId, agentId)));
        expect(healedFromLocal!.generation).toBe(outageHead!.generation);
        expect(healedFromLocal!.entries.every((e) => e.kind !== "file" || typeof e.binary === "boolean")).toBe(true);

        await db.update(agentFileRoots)
          .set({ entries: outageStripped })
          .where(and(eq(agentFileRoots.companyId, companyId), eq(agentFileRoots.agentId, agentId)));
        await loseLocalProjection();
        const coldDuringOutage = await instructions.getBundle(agentRow!);
        expect(coldDuringOutage.files.map((f) => f.path)).toEqual(warmDuringOutage.files.map((f) => f.path));
        const [unhealedAfterColdOutage] = await db.select().from(agentFileRoots)
          .where(and(eq(agentFileRoots.companyId, companyId), eq(agentFileRoots.agentId, agentId)));
        expect(unhealedAfterColdOutage!.entries.find((e) => e.kind === "file" && e.path === "outage-text.bin")).not.toHaveProperty("binary");
      } finally {
        objects.failGetObject = false;
      }
    } finally {
      readdirSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it("caches findSaveRecord and getFileDates per snapshot generation and prevents overlapping G1/G3 date poisoning", async () => {
    const revisions = agentInstructionRevisionService(db);
    const instructions = agentInstructionsService(db);
    const [agentRow] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
    expect(agentRow).toBeDefined();
    const target = { companyId, agentId };

    const initial = await revisions.readCurrentAuthorized(target, board());
    expect(initial).not.toBeNull();

    const committedV1 = await revisions.commit(
      { ...target, entryFile, content: "# Identity v1\n", baseRevisionId: initial!.revision.id, source: "board" },
      board(),
    );
    expect(committedV1.changed).toBe(true);

    const { result: g1Snapshot, queries: firstReadQueries } = await captureQueries(() =>
      revisions.readCurrentAuthorized(target, board()),
    );
    expect(g1Snapshot?.content).toBe("# Identity v1\n");
    expect(g1Snapshot?.revision.actorUserId).toBe(userId);
    const g1Generation = getSnapshotDurableGeneration(g1Snapshot!);
    expect(g1Generation).toBeTruthy();
    expect(firstReadQueries.filter((q) => /activity_log/i.test(q))).toHaveLength(1);

    const { result: warmRepeat, queries: warmRepeatQueries } = await captureQueries(() =>
      revisions.readCurrentAuthorized(target, board()),
    );
    expect(warmRepeat).toEqual(g1Snapshot);
    expect(warmRepeatQueries.filter((q) => /activity_log/i.test(q))).toHaveLength(0);

    const { result: g1Dates, queries: firstDatesQueries } = await captureQueries(() =>
      instructions.getFileDates(agentRow!, entryFile, g1Snapshot!.revision.contentHash, g1Generation),
    );
    expect(g1Dates.updatedAt ?? g1Dates.createdAt).toBeTruthy();
    expect(firstDatesQueries.filter((q) => /activity_log/i.test(q))).toHaveLength(1);

    const { result: cachedDates, queries: cachedDatesQueries } = await captureQueries(() =>
      instructions.getFileDates(agentRow!, entryFile, g1Snapshot!.revision.contentHash, g1Generation),
    );
    expect(cachedDates).toEqual(g1Dates);
    expect(cachedDatesQueries.filter((q) => /activity_log/i.test(q))).toHaveLength(0);

    await loseLocalProjection();
    const { result: coldRepeat, queries: coldRepeatQueries } = await captureQueries(() =>
      revisions.readCurrentAuthorized(target, board()),
    );
    expect(coldRepeat).toEqual(g1Snapshot);
    expect(getSnapshotDurableGeneration(coldRepeat!)).toBe(g1Generation);
    expect(coldRepeatQueries.filter((q) => /activity_log/i.test(q))).toHaveLength(0);

    const committedV2 = await revisions.commit(
      { ...target, entryFile, content: "# Identity v2\n", baseRevisionId: committedV1.revision.id, source: "board" },
      board(),
    );
    const revertedToV1 = await revisions.commit(
      { ...target, entryFile, content: "# Identity v1\n", baseRevisionId: committedV2.revision.id, source: "board" },
      board(),
    );
    expect(revertedToV1.changed).toBe(true);

    const { result: g3Snapshot, queries: afterRevertQueries } = await captureQueries(() =>
      revisions.readCurrentAuthorized(target, board()),
    );
    const g3Generation = getSnapshotDurableGeneration(g3Snapshot!);
    expect(g3Generation).toBeTruthy();
    expect(g3Generation).not.toBe(g1Generation);
    expect(g3Snapshot?.content).toBe("# Identity v1\n");
    expect(g3Snapshot?.revision.createdAt).toBe(revertedToV1.revision.createdAt);
    expect(afterRevertQueries.filter((q) => /activity_log/i.test(q))).toHaveLength(1);

    const { result: delayedG1Dates, queries: delayedG1Queries } = await captureQueries(() =>
      instructions.getFileDates(agentRow!, entryFile, g1Snapshot!.revision.contentHash, g1Generation),
    );
    expect(delayedG1Dates).toEqual(g1Dates);
    expect(delayedG1Queries.filter((q) => /activity_log/i.test(q))).toHaveLength(0);

    const { result: g3Dates, queries: revertedDatesQueries } = await captureQueries(() =>
      instructions.getFileDates(agentRow!, entryFile, g3Snapshot!.revision.contentHash, g3Generation),
    );
    expect(g3Dates.updatedAt).toBe(revertedToV1.revision.createdAt);
    expect(revertedDatesQueries.filter((q) => /activity_log/i.test(q))).toHaveLength(1);
  });
});
