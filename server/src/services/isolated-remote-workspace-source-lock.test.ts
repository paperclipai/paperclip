import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { IsolatedRepositorySourceBusy, withIsolatedRepositorySourceLock } from "./isolated-remote-workspace-source.js";
import { withIndependentWorkspaceSourceLocks } from "./workspace-source-lock.js";
import { ensureManagedProjectWorkspace } from "./heartbeat/workspaces.js";

const runGit = promisify(execFile);

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Workspace source lock tests require Postgres: ${support.reason}`);

describePostgres("workspace source ownership during preparation", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("workspace-source-lock-");
    db = createDb(database.connectionString, { maxConnections: 1 });
    const rows = await db.execute(sql`select current_database() as name`);
    await db.execute(sql`alter database ${sql.identifier(String(rows[0].name))} set idle_in_transaction_session_timeout = '1s'`);
  });

  afterAll(async () => {
    try {
      await db?.$client.end({ timeout: 1 });
    } finally {
      await database?.cleanup();
    }
  });

  it("keeps preparation exclusive beyond the idle timeout while the ordinary pool stays usable", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    const preparation = withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
      await db.execute(sql`select 1`);
      entered();
      await pending;
      return withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "prepared");
    }).then(value => ({ value }), error => ({ error }));

    try {
      await started;
      await delay(1400);
      await expect(db.execute(sql`select 1 as usable`)).resolves.toMatchObject([{ usable: 1 }]);
      await expect(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "overlap", true))
        .rejects.toBeInstanceOf(IsolatedRepositorySourceBusy);
      await expect(withIsolatedRepositorySourceLock(db, randomUUID(), issueId, async () => "independent", true))
        .resolves.toBe("independent");
    } finally {
      release();
      await preparation;
    }
    expect(await preparation).toEqual({ value: "prepared" });
    await expect(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "next", true))
      .resolves.toBe("next");
  });

  it("releases a failed preparation and preserves the original failure", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    const failure = new Error("source preparation failed");
    await expect(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
      await delay(1400);
      throw failure;
    })).rejects.toBe(failure);
    await expect(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "recovered", true))
      .resolves.toBe("recovered");
  });

  // RC-53: a recovery timer armed inside one source scope later dispatched a
  // reattached run. Its preparation joined the committed scope and failed with
  // `Failed query: select pg_try_advisory_xact_lock(...)` on a closed connection.
  it("gives work detached from a finished scope its own source lock", async () => {
    const companyId = randomUUID(), outerIssueId = randomUUID(), laterIssueId = randomUUID();
    let fire!: () => void, entered!: () => void, release!: () => void;
    const fired = new Promise<void>(resolve => { fire = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    let detached!: Promise<unknown>;
    await withIsolatedRepositorySourceLock(db, companyId, outerIssueId, async () => {
      detached = fired.then(() => withIsolatedRepositorySourceLock(db, companyId, laterIssueId, async () => {
        entered();
        await pending;
        return "prepared";
      })).then(value => ({ value }), error => ({ error: String(error) }));
    });
    fire();
    expect(await Promise.race([started.then(() => "entered"), detached])).toBe("entered");
    try {
      await expect(withIsolatedRepositorySourceLock(db, companyId, laterIssueId, async () => "overlap", true))
        .rejects.toBeInstanceOf(IsolatedRepositorySourceBusy);
    } finally {
      release();
    }
    expect(await detached).toEqual({ value: "prepared" });
  });

  it("keeps an independent preparation's lock after the scope that started it commits", async () => {
    const companyId = randomUUID(), outerIssueId = randomUUID(), runIssueId = randomUUID();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    let preparation!: Promise<unknown>;
    await withIsolatedRepositorySourceLock(db, companyId, outerIssueId, async () => {
      preparation = withIndependentWorkspaceSourceLocks(db, { companyId, issueIds: [runIssueId] }, async () => {
        entered();
        await pending;
        return "prepared";
      }).then(value => ({ value }), error => ({ error: String(error) }));
      await started;
    });
    try {
      await expect(withIsolatedRepositorySourceLock(db, companyId, runIssueId, async () => "overlap", true))
        .rejects.toBeInstanceOf(IsolatedRepositorySourceBusy);
    } finally {
      release();
    }
    expect(await preparation).toEqual({ value: "prepared" });
  });

  it("lets the project lock holder prepare a managed checkout that another run waits to start", async () => {
    const companyId = randomUUID(), projectId = randomUUID();
    const home = await mkdtemp(join(tmpdir(), "paperclip-managed-checkout-lock-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "managed-checkout-lock");
    try {
      const repoUrl = join(home, "source");
      await mkdir(repoUrl);
      await runGit("git", ["init", repoUrl]);
      await writeFile(join(repoUrl, "README.md"), "shared checkout\n");
      await runGit("git", ["-C", repoUrl, "add", "README.md"]);
      await runGit("git", ["-C", repoUrl, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial"]);
      let holding!: () => void, entered!: () => void;
      const held = new Promise<void>(resolve => { holding = resolve; });
      const waiting = new Promise<void>(resolve => { entered = resolve; });
      const holder = withIndependentWorkspaceSourceLocks(db, { companyId, issueIds: [randomUUID()], projectIds: [projectId] }, async () => {
        holding();
        await waiting;
        while ((await db.execute(sql`select 1 from pg_locks where locktype = 'advisory' and not granted`)).length === 0) await delay(50);
        return ensureManagedProjectWorkspace({ companyId, projectId, repoUrl });
      });
      await held;
      const waiter = withIndependentWorkspaceSourceLocks(db, { companyId, issueIds: [randomUUID()] }, async () => {
        entered();
        return ensureManagedProjectWorkspace({ companyId, projectId, repoUrl });
      });
      const [first, second] = await Promise.all([holder, waiter]);
      expect(first).toEqual({ cwd: second.cwd, warning: null });
      expect(second.warning).toBeNull();
      expect(await readFile(join(first.cwd, "README.md"), "utf8")).toBe("shared checkout\n");
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });
});
