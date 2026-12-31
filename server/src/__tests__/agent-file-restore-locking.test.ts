import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { agentFileRoots, agents, authUsers, closeFileStorageDb, companies, companyMemberships, createDb, fileStorageDb, principalPermissionGrants } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { agentFileStore, fileHash } from "../services/agent-file-store.js";
import { removeRuntimeAssetTree } from "../services/native-runtime/runtime-asset-retention.js";
import { buildNativeRuntimeContext } from "../services/native-runtime/runtime-context.js";
import { agentInstructionRevisionService } from "../services/agent-instruction-revisions.js";
import { agentInstructionsService, resolveManagedInstructionsRoot } from "../services/agent-instructions.js";

const objects = vi.hoisted(() => ({
  bytes: new Map<string, Buffer>(),
  downloads: [] as Array<{ objectKey: string; agentRowLocked: boolean | null }>,
  probe: null as null | (() => Promise<boolean>),
  gate: null as null | { opened: Promise<void>; reached: () => void; holdAll?: boolean },
  delayMs: 0,
}));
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
    const gate = objects.gate;
    if (gate) {
      if (!gate.holdAll) objects.gate = null;
      gate.reached();
      await gate.opened;
    }
    objects.downloads.push({ objectKey, agentRowLocked: objects.probe ? await objects.probe() : null });
    if (objects.delayMs) await new Promise(resolve => setTimeout(resolve, objects.delayMs));
    return { stream: Readable.from([body]) };
  },
}) }));

describe("agent file restore locking", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let observer: ReturnType<typeof createDb>;
  let home: string, companyId: string, agentId: string, userId: string, root: string;
  const entryFile = "AGENTS.md";
  const board = () => ({ type: "board" as const, userId, source: "session" as const });
  const target = () => ({ companyId, agentId });

  const lockCheckQuery = () => sql`select id from agents where id = ${agentId} for share nowait`;
  async function agentRowLocked(): Promise<boolean> {
    try {
      await observer.transaction(async tx => { await tx.execute(lockCheckQuery()); });
      return false;
    } catch (error) {
      const code = (error as { code?: string; cause?: { code?: string } }).code ?? (error as { cause?: { code?: string } }).cause?.code;
      if (code === "55P03") return true;
      throw error;
    }
  }
  async function head() {
    const [row] = await db.select().from(agentFileRoots).where(and(eq(agentFileRoots.companyId, companyId), eq(agentFileRoots.agentId, agentId)));
    return row!;
  }
  async function loseLocalProjection() {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(path.join(path.dirname(root), "file-sync", "durable-generation"), { force: true });
  }
  async function nativeInstructions(file?: string, workingCopy?: { rootPath: string; entryPath: string }) {
    const [agent] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
    const context = await buildNativeRuntimeContext({
      db, agent: { ...agent!, adapterType: "paperclip_runner" }, runId: randomUUID(),
      runtimeConfig: {}, runtimeSkillEntries: [], appTools: "disabled", instructionWorkingCopy: workingCopy,
    });
    const { bundle, entryPath } = context.instructions;
    try {
      return await fs.readFile(path.join(bundle.rootPath, file ?? entryPath), "utf8");
    } finally {
      await removeRuntimeAssetTree(bundle.rootPath);
    }
  }

  async function stagingLeftovers() {
    return (await fs.readdir(path.dirname(root))).filter(name => name.startsWith(".agent-files-"));
  }

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("agent-file-restore-locking-");
    db = createDb(database.connectionString);
    observer = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => {
    await observer?.$client.end({ timeout: 1 });
    if (db) { await closeFileStorageDb(db, 1); await db.$client.end({ timeout: 1 }); }
    await database?.cleanup();
  });
  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-file-restore-locking-")));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_DURABLE_AGENT_FILES", "true");
    objects.bytes.clear(); objects.downloads.length = 0; objects.probe = null; objects.gate = null; objects.delayMs = 0;
    companyId = randomUUID(); agentId = randomUUID(); userId = randomUUID();
    root = resolveManagedInstructionsRoot({ id: agentId, companyId, name: "Owner", adapterConfig: {} });
    await db.insert(companies).values({ id: companyId, name: "Restore locking", issuePrefix: randomUUID().slice(0, 8) });
    await db.insert(authUsers).values({ id: userId, name: "Editor", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(agents).values({ id: agentId, companyId, name: "Owner",
      adapterConfig: { instructionsBundleMode: "managed", instructionsRootPath: root, instructionsEntryFile: entryFile } });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: userId, membershipRole: "operator" },
      { companyId, principalType: "agent", principalId: agentId, membershipRole: "member" },
    ]);
    await db.insert(principalPermissionGrants).values({ companyId, principalType: "user", principalId: userId,
      permissionKey: "agents:configure", scope: { agentIds: [agentId] } });
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, entryFile), "# Policy\n");
    expect((await agentInstructionRevisionService(db).readCommittedForRuntime(target()))?.content).toBe("# Policy\n");
    expect((await head()).entries.map(entry => entry.path)).toEqual([entryFile]);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(home, { recursive: true, force: true });
  });

  async function whileHolding(lock: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<unknown>, check: () => Promise<void>) {
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    let holding!: () => void;
    const held = new Promise<void>(resolve => { holding = resolve; });
    const holder = db.transaction(async tx => { await lock(tx); holding(); await released; });
    await Promise.race([held, holder]);
    try { await check(); } finally { release(); }
    await holder;
  }

  it("downloads a cold single-file managed native instruction bundle once", async () => {
    await loseLocalProjection();
    objects.probe = agentRowLocked;
    expect(await nativeInstructions()).toBe("# Policy\n");
    expect(objects.downloads).toEqual([{ objectKey: expect.any(String), agentRowLocked: false }]);
    expect(await stagingLeftovers()).toEqual([]);
  });

  it("discards the cold bundle when its agent configuration changes during download", async () => {
    await loseLocalProjection();
    const [agent] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
    objects.probe = async () => {
      await db.update(agents).set({ adapterConfig: { ...agent!.adapterConfig, instructionsRootPath: null } })
        .where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
      return false;
    };
    expect(await agentInstructionsService(db).readColdManagedRuntimeBundle(agent!)).toBeNull();
    expect(objects.downloads).toHaveLength(1);
  });

  it("rejects a corrupted managed entry before publishing native instructions", async () => {
    await loseLocalProjection();
    const entry = (await head()).entries[0];
    if (entry?.kind !== "file" || !entry.objectKey) throw new Error("Missing fixture object");
    objects.bytes.set(entry.objectKey, Buffer.from("# Defect\n"));
    await expect(nativeInstructions()).rejects.toThrow("does not match its committed digest");
    expect(objects.downloads).toHaveLength(1);
  });

  it("still restores the managed projection for an editable working copy", async () => {
    await loseLocalProjection();
    expect(await nativeInstructions(entryFile, { rootPath: root, entryPath: entryFile })).toBe("# Policy\n");
    expect(await fs.readFile(path.join(root, entryFile), "utf8")).toBe("# Policy\n");
  });

  it("keeps siblings in a cold multi-file native bundle", async () => {
    await agentFileStore(db).write({ ...target(), path: "notes.md", bytes: Buffer.from("Notes\n"), baseHash: null }, board());
    await loseLocalProjection();
    expect(await nativeInstructions("notes.md")).toBe("Notes\n");
    expect(await fs.readFile(path.join(root, entryFile), "utf8")).toBe("# Policy\n");
  });

  it("a lock check does not block another lock check", async () => {
    await whileHolding(tx => tx.execute(lockCheckQuery()), async () => {
      expect(await agentRowLocked()).toBe(false);
    });
  });

  it("a lock check detects the product's agent row lock", async () => {
    await whileHolding(tx => tx.select().from(agents).where(eq(agents.id, agentId)).for("update"), async () => {
      expect(await agentRowLocked()).toBe(true);
    });
    expect(await agentRowLocked()).toBe(false);
  });

  it("downloads a stale projection without holding the agent row lock", async () => {
    await loseLocalProjection();
    objects.probe = agentRowLocked;
    objects.delayMs = 300;
    let lockedMs = 0;
    let sampling = true;
    const sampler = (async () => {
      let last = performance.now();
      while (sampling) {
        const locked = await agentRowLocked();
        const now = performance.now();
        if (locked) lockedMs += now - last;
        last = now;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    })();
    const startedAt = performance.now();
    let current: Awaited<ReturnType<ReturnType<typeof agentInstructionRevisionService>["readCommittedForRuntime"]>>;
    let elapsedMs: number;
    try {
      current = await agentInstructionRevisionService(db).readCommittedForRuntime(target());
      elapsedMs = performance.now() - startedAt;
    } finally {
      sampling = false;
      await sampler;
    }
    console.info(JSON.stringify({ metric: "agent_file_restore_row_lock", downloads: objects.downloads.length,
      downloadsWhileLocked: objects.downloads.filter(download => download.agentRowLocked).length, lockedMs: Math.round(lockedMs), elapsedMs: Math.round(elapsedMs) }));
    expect(current?.content).toBe("# Policy\n");
    expect(objects.downloads).toEqual([{ objectKey: expect.any(String), agentRowLocked: false }]);
    expect(lockedMs).toBeLessThan(150);
    expect(await fs.readFile(path.join(path.dirname(root), "file-sync", "durable-generation"), "utf8")).toBe((await head()).generation);
    expect(await stagingLeftovers()).toEqual([]);
  });

  it.each(["history", "revision"] as const)("a %s read downloads a stale projection without holding the agent row lock", async (operation) => {
    const service = agentInstructionRevisionService(db);
    const current = await service.readCurrent(target(), board());
    await loseLocalProjection();
    objects.probe = agentRowLocked;
    if (operation === "history") {
      await expect(service.history({ ...target(), entryFile }, board())).resolves.toMatchObject({ revisions: expect.any(Array) });
    } else {
      await expect(service.readRevision({ ...target(), entryFile, revisionId: current!.revision.id }, board()))
        .resolves.toMatchObject({ content: "# Policy\n" });
    }
    expect(objects.downloads).toEqual([{ objectKey: expect.any(String), agentRowLocked: false }]);
    expect(await stagingLeftovers()).toEqual([]);
  });

  it.each(["revision", "native bundle"] as const)("serves the latest %s when a writer commits during the download", async (source) => {
    await loseLocalProjection();
    let open!: () => void, reached!: () => void;
    const opened = new Promise<void>(resolve => { open = resolve; });
    const reachedPromise = new Promise<void>(resolve => { reached = resolve; });
    objects.gate = { opened, reached };
    const before = (await head()).generation;
    const reader = source === "native bundle" ? nativeInstructions()
      : agentInstructionRevisionService(db).readCommittedForRuntime(target()).then(snapshot => snapshot?.content);
    await Promise.race([reachedPromise, reader.then(() => { throw new Error("Missing instruction download"); })]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const written = await Promise.race([
        agentFileStore(db).write({ companyId, agentId, path: entryFile, bytes: Buffer.from("# Policy v2\n"), baseHash: fileHash(Buffer.from("# Policy\n")) }, board()),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("the writer waited for the reader's download")), 5_000);
        }),
      ]);
      expect(written).toMatchObject({ changed: true });
    } finally {
      clearTimeout(timer);
      open();
    }
    const current = await reader;
    const after = await head();
    expect(after.generation).not.toBe(before);
    expect(current).toBe("# Policy v2\n");
    expect(await fs.readFile(path.join(root, entryFile), "utf8")).toBe("# Policy v2\n");
    expect(await fs.readFile(path.join(path.dirname(root), "file-sync", "durable-generation"), "utf8")).toBe(after.generation);
    expect(await stagingLeftovers()).toEqual([]);
  });

  it("fails once, without the row lock and without retrying, when the staged download fails", async () => {
    await loseLocalProjection();
    const attempts: boolean[] = [];
    objects.probe = async () => {
      attempts.push(await agentRowLocked());
      throw new Error("object storage unavailable");
    };
    await expect(agentInstructionRevisionService(db).readCommittedForRuntime(target())).rejects.toThrow("object storage unavailable");
    expect(attempts).toEqual([false]);
    expect(await stagingLeftovers()).toEqual([]);
  });

  it("restores under the lock as before when the head keeps changing during every download", async () => {
    await loseLocalProjection();
    const store = agentFileStore(db);
    let version = 0;
    const realGet = objects.probe;
    objects.probe = async () => {
      if (version < 2) {
        version++;
        await db.update(agentFileRoots).set({ generation: randomUUID() })
          .where(and(eq(agentFileRoots.companyId, companyId), eq(agentFileRoots.agentId, agentId)));
      }
      return realGet ? realGet() : false;
    };
    expect((await store.read(companyId, agentId, entryFile, board()))?.toString("utf8")).toBe("# Policy\n");
    expect(objects.downloads).toHaveLength(3);
    expect(await fs.readFile(path.join(path.dirname(root), "file-sync", "durable-generation"), "utf8")).toBe((await head()).generation);
    expect(await stagingLeftovers()).toEqual([]);
  });

  it("serializes shared projection reads behind an active write so readers never observe partial or removed files", async () => {
    const store = agentFileStore(db);
    const instructions = agentInstructionsService(db);
    const revisions = agentInstructionRevisionService(db);
    const [agentRow] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
    expect(agentRow).toBeDefined();

    let releaseWriter!: () => void;
    const writerGate = new Promise<void>((resolve) => { releaseWriter = resolve; });
    let writerInsideLock!: () => void;
    const writerEntered = new Promise<void>((resolve) => { writerInsideLock = resolve; });

    const writePromise = store.locked(companyId, agentId, board(), true, async (_tx, _agent, managedRoot) => {
      // Simulate mid-save state where the file has been removed before replacement.
      await fs.rm(path.join(managedRoot, entryFile), { force: true });
      writerInsideLock();
      await writerGate;
      await fs.writeFile(path.join(managedRoot, entryFile), "# Updated\n", "utf8");
    });

    await writerEntered;

    let readFinishedEarly = false;
    const bundlePromise = instructions.getBundle(agentRow!).then((result) => {
      readFinishedEarly = true;
      return result;
    });
    const currentPromise = revisions.readCurrent(target(), board());
    const downloadPromise = store.download(companyId, agentId, entryFile, board());

    // Give the shared readers a brief window to prove they wait for the active writer.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(readFinishedEarly).toBe(false);

    releaseWriter();
    await writePromise;

    const [bundle, current, download] = await Promise.all([bundlePromise, currentPromise, downloadPromise]);
    expect(bundle.files.some((file) => file.path === entryFile)).toBe(true);
    expect(current?.content).toBe("# Updated\n");
    expect(download).not.toBeNull();
    const chunks: Buffer[] = [];
    for await (const chunk of download!.stream) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString("utf8")).toBe("# Updated\n");
  });

  it("serves cold durable getBundle, readFile, and readCurrent directly without downloading unrelated files", async () => {
    const store = agentFileStore(db);
    const instructions = agentInstructionsService(db);
    const revisions = agentInstructionRevisionService(db);

    await store.write({ companyId, agentId, path: "docs/TOOLS.md", bytes: Buffer.from("## Tools\n"), baseHash: null }, board());
    await store.write({ companyId, agentId, path: "notes/extra.md", bytes: Buffer.from("unrelated note\n"), baseHash: null }, board());
    await store.write({ companyId, agentId, path: "assets/logo.png", bytes: Buffer.from([137, 80, 78, 71, 0, 1]), baseHash: null }, board());
    const largeBytes = Buffer.alloc(1024 * 1024 + 32, 0x41);
    await store.write({ companyId, agentId, path: "artifacts/big.bin", bytes: largeBytes, baseHash: null }, board());

    const [agentRow] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
    expect(agentRow).toBeDefined();

    // Capture warm-disk baselines before clearing the local projection.
    const warmBundle = await instructions.getBundle(agentRow!);
    const warmTools = await instructions.readFile(agentRow!, "docs/TOOLS.md");
    const warmCurrent = await revisions.readCurrent(target(), board());
    const warmBig = await instructions.readFile(agentRow!, "artifacts/big.bin");

    const durableHead = await head();
    const objectKeyOf = (filePath: string) => {
      const entry = durableHead.entries.find((e) => e.kind === "file" && e.path === filePath);
      if (!entry || entry.kind !== "file") throw new Error(`missing durable entry ${filePath}`);
      return entry.objectKey!;
    };

    await loseLocalProjection();
    objects.downloads.length = 0;
    objects.probe = agentRowLocked;

    // 1. Cold getBundle() must use durable metadata directly with 0 S3 object downloads.
    const coldBundle = await instructions.getBundle(agentRow!);
    expect(objects.downloads).toEqual([]);
    expect(coldBundle).toEqual(warmBundle);

    // 2. Cold readCurrent() must download ONLY AGENTS.md without holding the row lock.
    const coldCurrent = await revisions.readCurrent(target(), board());
    expect(coldCurrent).toEqual(warmCurrent);
    expect(objects.downloads).toEqual([{ objectKey: objectKeyOf(entryFile), agentRowLocked: false }]);

    // 3. Cold readFile() for a supporting text file downloads ONLY that single file.
    objects.downloads.length = 0;
    const coldTools = await instructions.readFile(agentRow!, "docs/TOOLS.md");
    expect(coldTools).toEqual(warmTools);
    expect(objects.downloads).toEqual([{ objectKey: objectKeyOf("docs/TOOLS.md"), agentRowLocked: false }]);

    // 4. Cold readFile() for >1 MiB file downloads 0 objects and matches warm metadata.
    objects.downloads.length = 0;
    const coldBig = await instructions.readFile(agentRow!, "artifacts/big.bin");
    expect(coldBig).toEqual(warmBig);
    expect(objects.downloads).toEqual([]);

    // 5. Security & error parity on cold durable reads (0 S3 downloads).
    await expect(instructions.readFile(agentRow!, "../escape.md")).rejects.toMatchObject({ status: 422 });
    await expect(instructions.readFile(agentRow!, "missing.md")).rejects.toMatchObject({ status: 404 });
    await expect(instructions.readFile(agentRow!, "docs")).rejects.toMatchObject({ status: 422 });
    expect(objects.downloads).toEqual([]);

    // 6. Stale local tree with a conflicting file type (e.g. old file at "docs" while committed head has "docs/TOOLS.md")
    // must not block direct durable reads.
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, "docs"), "stale file", "utf8");
    const staleConflictTools = await instructions.readFile(agentRow!, "docs/TOOLS.md");
    expect(staleConflictTools).toEqual(warmTools);
    // Unchanged durable object bytes are served from the content-addressed byte cache.
    expect(objects.downloads).toEqual([]);

    // 7. getBundleLocation still restores the local projection so callers receiving rootPath get current files on disk.
    objects.downloads.length = 0;
    const location = await instructions.getBundleLocation(agentRow!);
    expect(location.rootPath).toBe(root);
    expect(await fs.readFile(path.join(root, "docs/TOOLS.md"), "utf8")).toBe("## Tools\n");
    expect(await stagingLeftovers()).toEqual([]);
  });

  it("coalesces concurrent cold full-projection restores via singleflight", async () => {
    const store = agentFileStore(db);
    await store.write({ companyId, agentId, path: "docs/TOOLS.md", bytes: Buffer.from("## Tools\n"), baseHash: null }, board());
    await loseLocalProjection();
    objects.downloads.length = 0;

    let open!: () => void;
    let reached!: () => void;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    const reachedPromise = new Promise<void>((resolve) => { reached = resolve; });
    objects.gate = { opened, reached, holdAll: true };
    objects.probe = agentRowLocked;

    const first = agentInstructionRevisionService(db).readCommittedForRuntime(target());
    await reachedPromise;
    let secondAttemptSettled!: () => void;
    const secondJoined = new Promise<void>((resolve) => { secondAttemptSettled = resolve; });
    let captureSecondTx = true;
    const storageDb = fileStorageDb(db);
    const origTransaction = storageDb.transaction.bind(storageDb);
    const txSpy = vi.spyOn(storageDb, "transaction").mockImplementation(((...args: Parameters<typeof storageDb.transaction>) => {
      const pending = origTransaction(...args);
      if (captureSecondTx) {
        captureSecondTx = false;
        void pending.catch(() => {}).finally(() => setImmediate(secondAttemptSettled));
      }
      return pending;
    }) as typeof storageDb.transaction);
    const second = agentInstructionRevisionService(db).history({ ...target(), entryFile }, board());
    try {
      await secondJoined;
    } finally {
      txSpy.mockRestore();
      objects.gate = null;
      open();
    }

    const [runtimeCurrent, historyResult] = await Promise.all([first, second]);
    expect(runtimeCurrent?.content).toBe("# Policy\n");
    expect(historyResult.revisions).toEqual(expect.any(Array));
    // Only 2 objects exist in the root (AGENTS.md + docs/TOOLS.md); both callers share 1 restore, not 2.
    expect(objects.downloads).toHaveLength(2);
    expect(objects.downloads.every((d) => d.agentRowLocked === false)).toBe(true);
    expect(await fs.readFile(path.join(path.dirname(root), "file-sync", "durable-generation"), "utf8")).toBe((await head()).generation);
    expect(await stagingLeftovers()).toEqual([]);
  });

  it("propagates a singleflight restore failure cleanly to all waiting callers without leftovers", async () => {
    await loseLocalProjection();
    objects.downloads.length = 0;

    let open!: () => void;
    let reached!: () => void;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    const reachedPromise = new Promise<void>((resolve) => { reached = resolve; });
    let failOnRelease = false;
    objects.probe = async () => {
      if (!failOnRelease) {
        failOnRelease = true;
        reached();
        await opened;
        throw new Error("s3 read failed");
      }
      throw new Error("unexpected second download attempt");
    };

    const first = agentInstructionRevisionService(db).readCommittedForRuntime(target());
    await reachedPromise;
    const second = agentInstructionRevisionService(db).history({ ...target(), entryFile }, board());
    await new Promise((resolve) => setTimeout(resolve, 100));
    open();

    await expect(first).rejects.toThrow("s3 read failed");
    await expect(second).rejects.toThrow("s3 read failed");
    expect(objects.downloads).toHaveLength(0);
    expect(await stagingLeftovers()).toEqual([]);
  });

  it("serves warm readCommittedForRuntime and exportFiles via lock-free durable MVCC reads without transactions and observes subsequent writes", async () => {
    const store = agentFileStore(db);
    await store.write({ companyId, agentId, path: "docs/TOOLS.md", bytes: Buffer.from("## Tools v1\n"), baseHash: null }, board());
    const [agentRow] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
    expect(agentRow).toBeDefined();

    // Warm the content-addressed durable byte cache once.
    const revisions = agentInstructionRevisionService(db);
    const instructions = agentInstructionsService(db);
    const [warmCurrent, warmExport] = await Promise.all([
      revisions.readCommittedForRuntime(target()),
      instructions.exportFiles(agentRow!, { rejectSymlinks: true }),
    ]);
    expect(warmCurrent?.content).toBe("# Policy\n");
    expect(warmExport.files).toEqual({
      "AGENTS.md": "# Policy\n",
      "docs/TOOLS.md": "## Tools v1\n",
    });

    // Subsequent warm turn: 0 DB transactions (no FOR UPDATE/FOR SHARE locks) and 0 S3 downloads.
    objects.downloads.length = 0;
    const storageDb = fileStorageDb(db);
    const txSpy = vi.spyOn(storageDb, "transaction");
    try {
      const [secondCurrent, secondExport] = await Promise.all([
        revisions.readCommittedForRuntime(target()),
        instructions.exportFiles(agentRow!, { rejectSymlinks: true }),
      ]);
      expect(secondCurrent?.content).toBe("# Policy\n");
      expect(secondExport.files).toEqual({
        "AGENTS.md": "# Policy\n",
        "docs/TOOLS.md": "## Tools v1\n",
      });
      expect(txSpy).not.toHaveBeenCalled();
      expect(objects.downloads).toEqual([]);
    } finally {
      txSpy.mockRestore();
    }

    // Fail-closed freshness: after a new commit, both readers immediately observe the new head.
    await store.write({
      companyId,
      agentId,
      path: entryFile,
      bytes: Buffer.from("# Policy v2\n"),
      baseHash: fileHash(Buffer.from("# Policy\n")),
    }, board());
    const [updatedCurrent, updatedExport] = await Promise.all([
      revisions.readCommittedForRuntime(target()),
      instructions.exportFiles(agentRow!, { rejectSymlinks: true }),
    ]);
    expect(updatedCurrent?.content).toBe("# Policy v2\n");
    expect(updatedExport.files["AGENTS.md"]).toBe("# Policy v2\n");
    expect(updatedExport.files["docs/TOOLS.md"]).toBe("## Tools v1\n");
  });

  it("reuses verified local files and cache for large (>512 KiB) durable instructions without S3 downloads and falls back to S3 on local mismatch", async () => {
    const store = agentFileStore(db);
    const largeBody = `# Large Policy\n${"x".repeat(600 * 1024)}\n`;
    const largeRef = `## Large Reference\n${"y".repeat(1_200 * 1024)}\n`;
    await store.write({
      companyId,
      agentId,
      path: entryFile,
      bytes: Buffer.from(largeBody),
      baseHash: fileHash(Buffer.from("# Policy\n")),
    }, board());
    await store.write({
      companyId,
      agentId,
      path: "docs/LARGE.md",
      bytes: Buffer.from(largeRef),
      baseHash: null,
    }, board());
    const [agentRow] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
    expect(agentRow).toBeDefined();

    // Warm reads of both a 600 KiB entry and a 1.2 MiB supporting file avoid S3 downloads via verified local files / cache.
    objects.downloads.length = 0;
    const revisions = agentInstructionRevisionService(db);
    const instructions = agentInstructionsService(db);
    const [current, exported] = await Promise.all([
      revisions.readCommittedForRuntime(target()),
      instructions.exportFiles(agentRow!, { rejectSymlinks: true }),
    ]);
    expect(current?.content).toBe(largeBody);
    expect(exported.files["AGENTS.md"]).toBe(largeBody);
    expect(exported.files["docs/LARGE.md"]).toBe(largeRef);
    expect(objects.downloads).toEqual([]);

    // Tampering with the >1 MiB local file (uncached in memory) fails closed to verified S3 bytes.
    await fs.writeFile(path.join(root, "docs/LARGE.md"), "corrupted local bytes\n", "utf8");
    const recovered = await instructions.exportFiles(agentRow!, { rejectSymlinks: true });
    expect(recovered.files["docs/LARGE.md"]).toBe(largeRef);
    expect(objects.downloads).toHaveLength(1);
  });
});
