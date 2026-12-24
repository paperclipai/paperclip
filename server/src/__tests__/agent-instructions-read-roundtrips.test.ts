import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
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
import { agentInstructionRevisionService } from "../services/agent-instruction-revisions.js";
import { agentInstructionsService, resolveManagedInstructionsRoot } from "../services/agent-instructions.js";

const objects = vi.hoisted(() => ({
  bytes: new Map<string, Buffer>(),
  downloads: [] as string[],
  onDownload: null as null | ((objectKey: string) => Promise<void>),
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
      const body = objects.bytes.get(objectKey);
      if (!body) throw new Error("fixture object missing");
      objects.downloads.push(objectKey);
      await objects.onDownload?.(objectKey);
      return { stream: Readable.from([body]) };
    },
  }),
}));

describe("agent instructions read DB roundtrips", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string;
  let companyId: string;
  let agentId: string;
  let userId: string;
  let unauthorizedUserId: string;
  let root: string;
  const entryFile = "AGENTS.md";
  const board = () => ({ type: "board" as const, userId, source: "session" as const });
  const target = () => ({ companyId, agentId });

  async function captureQueries<T>(
    fn: (queries: readonly string[]) => Promise<T>,
  ): Promise<{ result: T; queries: string[] }> {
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
      const result = await fn(queries);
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
    database = await startEmbeddedPostgresTestDatabase("agent-inst-read-rt-");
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
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-inst-read-rt-")));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_DURABLE_AGENT_FILES", "true");
    objects.bytes.clear();
    objects.downloads.length = 0;
    objects.onDownload = null;

    companyId = randomUUID();
    agentId = randomUUID();
    userId = randomUUID();
    unauthorizedUserId = randomUUID();
    root = resolveManagedInstructionsRoot({ id: agentId, companyId, name: "Owner", adapterConfig: {} });

    await db.insert(companies).values({ id: companyId, name: "Read RT Co", issuePrefix: randomUUID().slice(0, 8) });
    await db.insert(authUsers).values([
      { id: userId, name: "Editor", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() },
      { id: unauthorizedUserId, name: "Outsider", email: `${unauthorizedUserId}@example.test`, createdAt: new Date(), updatedAt: new Date() },
    ]);
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Owner",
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
    await fs.writeFile(path.join(root, entryFile), "# Policy\n");
    const store = agentFileStore(db);
    await store.write({ companyId, agentId, path: "docs/TOOLS.md", bytes: Buffer.from("## Tools\n"), baseHash: null }, board());
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(home, { recursive: true, force: true });
  });

  it("cold durable getBundle and readFile skip FOR SHARE transaction and query agent_file_roots once", async () => {
    const instructions = agentInstructionsService(db);
    const [agentRow] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
    expect(agentRow).toBeDefined();

    const warmBundle = await instructions.getBundle(agentRow!);
    const warmTools = await instructions.readFile(agentRow!, "docs/TOOLS.md");

    await loseLocalProjection();
    objects.downloads.length = 0;

    const { result: coldBundle, queries: bundleQueries } = await captureQueries(() => instructions.getBundle(agentRow!));
    expect(coldBundle).toEqual(warmBundle);
    expect(objects.downloads).toEqual([]);
    expect(bundleQueries.filter((q) => /agent_file_roots/i.test(q))).toHaveLength(1);
    expect(bundleQueries.some((q) => /^\s*begin\b/i.test(q))).toBe(false);
    expect(bundleQueries.some((q) => /\bfor\s+share\b/i.test(q))).toBe(false);
    expect(bundleQueries).toHaveLength(1);

    const { result: coldTools, queries: fileQueries } = await captureQueries(() => instructions.readFile(agentRow!, "docs/TOOLS.md"));
    expect(coldTools).toEqual(warmTools);
    expect(objects.downloads).toHaveLength(1);
    expect(fileQueries.filter((q) => /agent_file_roots/i.test(q))).toHaveLength(1);
    expect(fileQueries.some((q) => /^\s*begin\b/i.test(q))).toBe(false);
    expect(fileQueries.some((q) => /\bfor\s+share\b/i.test(q))).toBe(false);
    expect(fileQueries).toHaveLength(1); // 1x agent_file_roots (activity_log file dates served from cache)
  });

  it("cold durable readCurrent with pre-authorized agent skips duplicate authz, skips FOR SHARE tx, and overlaps findSaveRecord with S3 fetch", async () => {
    const revisions = agentInstructionRevisionService(db);
    const [agentRow] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
    expect(agentRow).toBeDefined();

    await loseLocalProjection();
    objects.downloads.length = 0;

    let releaseDownload!: () => void;
    const downloadGate = new Promise<void>((resolve) => { releaseDownload = resolve; });
    let downloadStarted!: () => void;
    const downloadStartedPromise = new Promise<void>((resolve) => { downloadStarted = resolve; });
    objects.onDownload = async () => {
      downloadStarted();
      await downloadGate;
    };

    const { result: coldCurrent, queries } = await captureQueries(async (liveQueries) => {
      const pending = revisions.readCurrentAuthorized(target(), board());
      await downloadStartedPromise;
      await vi.waitFor(() => {
        expect(liveQueries.some((q) => /activity_log/i.test(q))).toBe(true);
      });
      releaseDownload();
      return pending;
    });

    expect(objects.downloads).toHaveLength(1);
    objects.onDownload = null;
    await revisions.materializeCurrent(target());
    const warmCurrent = await revisions.readCurrent(target(), board());

    expect(coldCurrent).toEqual(warmCurrent);
    expect(queries.filter((q) => /agent_file_roots/i.test(q))).toHaveLength(1);
    expect(queries.some((q) => /^\s*begin\b/i.test(q))).toBe(false);
    expect(queries.some((q) => /\bfor\s+share\b/i.test(q))).toBe(false);
    expect(queries.some((q) => /company_memberships|principal_permission_grants/i.test(q))).toBe(false);
    expect(queries).toHaveLength(2);
  });

  it("direct readCurrent without alreadyAuthorized still enforces authz and queries agent_file_roots at most once", async () => {
    const revisions = agentInstructionRevisionService(db);
    await loseLocalProjection();

    await expect(
      revisions.readCurrent(target(), { type: "board", userId: unauthorizedUserId, source: "session" }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      revisions.readCurrent(target(), { type: "agent", agentId: randomUUID(), companyId: randomUUID() }),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      revisions.readCurrent(target(), { type: "board", source: "session" }),
    ).rejects.toMatchObject({ status: 403 });

    const { result, queries } = await captureQueries(() => revisions.readCurrent(target(), board()));
    expect(result?.content).toBe("# Policy\n");
    expect(queries.filter((q) => /agent_file_roots/i.test(q))).toHaveLength(1);
  });

  it("warm and stale local projections keep FOR SHARE locking and query agent_file_roots at most once", async () => {
    const instructions = agentInstructionsService(db);
    const [agentRow] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
    expect(agentRow).toBeDefined();

    // Warm local projection: must hold FOR SHARE and query agent_file_roots only once.
    const { result: warmBundle, queries: warmQueries } = await captureQueries(() => instructions.getBundle(agentRow!));
    expect(warmBundle.files.some((f) => f.path === entryFile)).toBe(true);
    expect(warmQueries.some((q) => /\bfor\s+share\b/i.test(q))).toBe(true);
    expect(warmQueries.filter((q) => /agent_file_roots/i.test(q))).toHaveLength(1);

    // Warm single-file read must probe only generation (never transfer the entries JSONB manifest).
    const { result: warmTools, queries: warmFileQueries } = await captureQueries(() => instructions.readFile(agentRow!, "docs/TOOLS.md"));
    expect(warmTools.content).toBe("## Tools\n");
    expect(warmFileQueries.some((q) => /\bfor\s+share\b/i.test(q))).toBe(true);
    const warmFileHeadQueries = warmFileQueries.filter((q) => /agent_file_roots/i.test(q));
    expect(warmFileHeadQueries).toHaveLength(1);
    expect(warmFileHeadQueries[0]).not.toMatch(/"entries"/i);

    // Stale local projection (dir exists, marker removed): must hold FOR SHARE and query agent_file_roots only once.
    await fs.rm(path.join(path.dirname(root), "file-sync", "durable-generation"), { force: true });
    const { result: staleBundle, queries: staleQueries } = await captureQueries(() => instructions.getBundle(agentRow!));
    expect(staleBundle).toEqual(warmBundle);
    expect(staleQueries.some((q) => /\bfor\s+share\b/i.test(q))).toBe(true);
    expect(staleQueries.filter((q) => /agent_file_roots/i.test(q))).toHaveLength(1);
  });

  it("cold durable reads observe an entry rename committed after the caller preloaded the agent row", async () => {
    const store = agentFileStore(db);
    const instructions = agentInstructionsService(db);
    const revisions = agentInstructionRevisionService(db);

    const [stalePreloadedAgent] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
    expect(stalePreloadedAgent).toBeDefined();

    // Another request/server renames the entry file after this request preloaded `stalePreloadedAgent`.
    await store.rename(
      {
        companyId,
        agentId,
        path: entryFile,
        renameTo: "ROOT.md",
        bytes: Buffer.from("# Renamed Policy\n"),
        baseHash: fileHash(Buffer.from("# Policy\n")),
      },
      board(),
    );
    await loseLocalProjection();
    objects.downloads.length = 0;

    // Cold getBundle with the stale preloaded agent must still see ROOT.md as the entry file in one joined query.
    const { result: bundle, queries: bundleQueries } = await captureQueries(() =>
      instructions.getBundle(stalePreloadedAgent!),
    );
    expect(bundle.entryFile).toBe("ROOT.md");
    expect(bundle.files.some((f) => f.path === "ROOT.md" && f.isEntryFile)).toBe(true);
    expect(bundle.files.some((f) => f.path === entryFile)).toBe(false);
    expect(bundleQueries).toHaveLength(1);
    expect(bundleQueries.some((q) => /\bfor\s+share\b/i.test(q))).toBe(false);

    // Cold readCurrentAuthorized must return the renamed ROOT.md snapshot, not null.
    const { result: current, queries: currentQueries } = await captureQueries(() =>
      revisions.readCurrentAuthorized(target(), board()),
    );
    expect(current?.revision.entryFile).toBe("ROOT.md");
    expect(current?.content).toBe("# Renamed Policy\n");
    expect(currentQueries).toHaveLength(2); // 1x joined agents+agent_file_roots + 1x activity_log
    expect(currentQueries.some((q) => /\bfor\s+share\b/i.test(q))).toBe(false);
  });
});
