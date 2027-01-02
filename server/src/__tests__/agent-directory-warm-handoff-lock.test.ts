import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentInstructionWorkingCopies,
  agents,
  authUsers,
  closeFileStorageDb,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  principalPermissionGrants,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { agentFileStore } from "../services/agent-file-store.js";
import { agentInstructionWorkingCopyService } from "../services/agent-instruction-working-copies.js";
import { resolveManagedInstructionsRoot } from "../services/agent-instructions.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("warm agent directory handoff shared-lock serialization", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string;
  let companyId: string;
  let agentId: string;
  let userId: string;
  let root: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("agent-directory-warm-handoff-");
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
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-directory-warm-handoff-")));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_EPHEMERAL_SERVER", "true");
    companyId = randomUUID();
    agentId = randomUUID();
    userId = randomUUID();
    root = resolveManagedInstructionsRoot({ id: agentId, companyId, name: "WarmOwner", adapterConfig: {} });
    await db.insert(companies).values({ id: companyId, name: "Warm Handoff Co", issuePrefix: randomUUID().slice(0, 8) });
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
      name: "WarmOwner",
      adapterConfig: { instructionsBundleMode: "managed", instructionsRootPath: root, instructionsEntryFile: "AGENTS.md" },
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
    await fs.writeFile(path.join(root, "AGENTS.md"), "# Warm Policy\n");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(home, { recursive: true, force: true });
  });

  async function seedWarmPredecessor() {
    const run1Id = randomUUID();
    const run2Id = randomUUID();
    await db.insert(heartbeatRuns).values([
      { id: run1Id, companyId, agentId, invocationSource: "on_demand", responsibleUserId: userId },
      { id: run2Id, companyId, agentId, invocationSource: "on_demand", responsibleUserId: userId },
    ]);
    const copies = agentInstructionWorkingCopyService(db);
    const copy1 = (await copies.prepare({ companyId, agentId, runId: run1Id, cwd: home, warm: true }))!;
    expect(copy1.state).toBe("prepared");
    const saved = await copies.checkpointWarm({ companyId, runId: run1Id });
    expect(saved?.state).toBe("warm_saved");
    return { copies, run1Id, run2Id, copy1 };
  }

  it("hands off a warm directory from a current local projection and updates predecessor/successor rows", async () => {
    const { copies, run1Id, run2Id, copy1 } = await seedWarmPredecessor();

    const copy2 = (await copies.prepare({
      companyId,
      agentId,
      runId: run2Id,
      cwd: home,
      warm: true,
      reuseRunId: run1Id,
    }))!;

    expect(copy2.state).toBe("prepared");
    expect(copy2.runId).toBe(run2Id);
    expect(copy2.executionRoot).toBe(copy1.executionRoot);
    expect(copy2.baseHash).toBe(copy1.baseHash);

    const rows = await db
      .select()
      .from(agentInstructionWorkingCopies)
      .where(and(eq(agentInstructionWorkingCopies.companyId, companyId), eq(agentInstructionWorkingCopies.agentId, agentId)));
    const predecessor = rows.find((row) => row.runId === run1Id);
    const successor = rows.find((row) => row.runId === run2Id);
    expect(predecessor?.state).toBe("superseded");
    expect(predecessor?.receipt).toMatchObject({ warm: true, successorRunId: run2Id });
    expect(successor?.state).toBe("prepared");
  });

  it("blocks a concurrent canonical writer until the shared-lock warm handoff transaction commits", async () => {
    const { copies, run1Id, run2Id } = await seedWarmPredecessor();

    let handoffInsideTx!: () => void;
    const handoffPaused = new Promise<void>((resolve) => {
      handoffInsideTx = resolve;
    });
    let releaseHandoff!: () => void;
    const handoffRelease = new Promise<void>((resolve) => {
      releaseHandoff = resolve;
    });

    const realRename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (oldPath, newPath) => {
      if (String(oldPath).endsWith(".next")) {
        handoffInsideTx();
        await handoffRelease;
      }
      return realRename(oldPath, newPath);
    });

    const handoffPromise = copies.prepare({
      companyId,
      agentId,
      runId: run2Id,
      cwd: home,
      warm: true,
      reuseRunId: run1Id,
    });

    await handoffPaused;

    let writerEntered = false;
    const store = agentFileStore(db);
    const writerPromise = store.locked(
      companyId,
      agentId,
      { type: "board", userId, isInstanceAdmin: true },
      true,
      async () => {
        writerEntered = true;
        return "written";
      },
    );

    // Deterministically wait until PostgreSQL reports the canonical writer blocked
    // on the `agents` tuple/transaction lock held FOR SHARE by the warm handoff.
    const deadline = Date.now() + 5_000;
    let writerBlockedInPg = false;
    while (Date.now() < deadline) {
      const [row] = await db.execute<{ waiting: number }>(sql`
        select count(*)::int as waiting
        from pg_locks l
        join pg_stat_activity a on a.pid = l.pid
        where not l.granted
          and a.datname = current_database()
          and a.query ilike '%from "agents"%'
          and (
            (l.relation = 'agents'::regclass and l.database = (select oid from pg_database where datname = current_database()))
            or l.locktype = 'transactionid'
          )
      `);
      if (Number(row?.waiting ?? 0) > 0) {
        writerBlockedInPg = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(writerBlockedInPg).toBe(true);
    expect(writerEntered).toBe(false);

    releaseHandoff();
    const [successor, writerResult] = await Promise.all([
      handoffPromise,
      writerPromise,
    ]);

    expect(successor?.state).toBe("prepared");
    expect(writerResult).toBe("written");
    expect(writerEntered).toBe(true);

    const rows = await db
      .select()
      .from(agentInstructionWorkingCopies)
      .where(and(eq(agentInstructionWorkingCopies.companyId, companyId), eq(agentInstructionWorkingCopies.agentId, agentId)));
    expect(rows.find((row) => row.runId === run1Id)?.state).toBe("superseded");
    expect(rows.find((row) => row.runId === run2Id)?.state).toBe("prepared");
  });
});
