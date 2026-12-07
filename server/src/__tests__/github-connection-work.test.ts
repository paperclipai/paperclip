import { deleteCompany } from "../services/company-deletion.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { randomUUID, generateKeyPairSync, verify, createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { applyPendingMigrations, companies, activityLog, companySecrets, connectionGrants, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, toolApplications, toolConnections } from "@paperclipai/db";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { createGitHubGrantContinuity } from "../services/tool-access/github-grant-continuity.js";
import { createPaperclipCloudConnector } from "../services/paperclip-cloud-connector.js";

const databaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_GITHUB_WORK_TEST_DATABASE_URL");
const embeddedSupport = databaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeDatabase = embeddedSupport.supported ? describe : describe.skip;

describeDatabase("GitHub coordinator with PostgreSQL and controlled Cloud HTTP (simulation)", () => {
  let db: ReturnType<typeof createDb>;
  let temporaryDatabase: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let server: Server, origin: string;
  let bindings: Array<Record<string, unknown>>;
  const signing = generateKeyPairSync("ed25519"), sealing = generateKeyPairSync("x25519");
  let heldBindingCompany: string | undefined, bindingGate: Promise<void> | undefined;
  let bindingArrived: (() => void) | undefined;
  let companyIds: string[] = [];
  beforeAll(async () => {
    if (databaseUrl) await applyPendingMigrations(databaseUrl);
    else temporaryDatabase = await startEmbeddedPostgresTestDatabase("paperclip-github-work-");
    db = createDb(databaseUrl ?? temporaryDatabase!.connectionString, {
      maxConnections: 4, idleTimeoutSeconds: 0, connectTimeoutSeconds: 0, maxLifetimeSeconds: 0,
    });
    // This explicitly assigned external test database is exclusive to this suite.
    await db.transaction(async tx => { await tx.execute(sql`SET LOCAL client_min_messages = warning`); await tx.execute(sql`TRUNCATE companies CASCADE`); });
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString();
      if (req.url!.startsWith("/v1/connector/")) {
        const body = JSON.parse(raw), [header, payload, signature] = body.request.split(".");
        expect(verify(null, Buffer.from(`${header}.${payload}`), signing.publicKey, Buffer.from(signature, "base64url"))).toBe(true);
        const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
        expect(claims.iss).toBe("instance"); expect(claims.env).toBe("test");
        expect(claims.aud).toBe(`${origin}${req.url}`);
        expect(claims.sh).toBe(createHash("sha256").update(body.binding).digest("base64url"));
        bindings.push(JSON.parse(body.binding));
        if (claims.cid === heldBindingCompany) {
          res.writeHead(200, { "content-type": "application/json" }); res.write("{");
          bindingArrived?.(); await bindingGate;
          res.end("}"); return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end("{}"); return;
      }
      res.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const address = server.address(); if (!address || typeof address === "string") throw new Error("HTTP fixture did not start");
    origin = `http://127.0.0.1:${address.port}`;
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterEach(async () => {
    vi.restoreAllMocks(); vi.useRealTimers();
    for (const id of companyIds) { await db.delete(activityLog).where(eq(activityLog.companyId, id)); await db.delete(companySecrets).where(eq(companySecrets.companyId, id)); await db.delete(companies).where(eq(companies.id, id)); } companyIds = [];
  });
  afterAll(async () => { server.close(); await once(server, "close"); await db.$client.end({ timeout: 1 }); await temporaryDatabase?.cleanup(); });

  async function fixture(ids: string[] = []) {
    bindings = [];
    const companyId = randomUUID(); companyIds.push(companyId);
    const [company] = await db.insert(companies).values({ id: companyId, name: "GitHub work test", issuePrefix: `GW${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}` }).returning();
    const [app] = await db.insert(toolApplications).values({ companyId, applicationKey: randomUUID(), name: "GitHub", type: "mcp_server", status: "active" }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId, applicationId: app!.id, uid: randomUUID(), name: "GitHub", status: "active", enabled: true,
      transport: "mcp_remote", authKind: "oauth", credentialPolicy: "per_user", config: { sourceTemplateKey: "github", oauth: { connectorProfile: "github.code" } }, transportConfig: {} }).returning();
    const [grant] = await db.insert(connectionGrants).values({ companyId, connectionId: connection!.id, kind: "user", subjectUserId: "owner", status: "active",
      credentialSecretRefs: [{ configPath: "oauth.access_token", secretId: randomUUID(), label: "Access", provider: "local_encrypted" }],
      providerTenant: { oauth: { accessTokenExpiresAt: new Date(Date.now() + 8 * 3600_000).toISOString(), refreshedAt: new Date().toISOString() }, github: {
        userId: "42", login: "octocat", installationCount: ids.length, repositoryCount: 1, repositorySelection: "all", installationIds: ids,
        installationOwnerLogins: ["octocat"], accessRevision: randomUUID(), lastAccessRefreshAt: new Date().toISOString(), webhookHealth: "healthy",
      } } }).returning();
    const connector = createPaperclipCloudConnector({ config: { baseUrl: origin, instanceId: "instance", environment: "test",
      signPrivateKey: signing.privateKey.export({ format: "jwk" }).d!, sealPrivateKey: sealing.privateKey.export({ format: "jwk" }).d! } });
    type Dependencies = Parameters<typeof createGitHubGrantContinuity>[1];
    const dependencies: Dependencies = {
      now: () => new Date(), currentCloudConnector: () => connector,
      refreshOAuthGrantCredentials: async input => (await db.select().from(connectionGrants).where(eq(connectionGrants.id, input.grantId)))[0]!,
      resolveOAuthGrantSecret: (async () => ({ value: "controlled-token" })) as Dependencies["resolveOAuthGrantSecret"],
    };
    const service = createGitHubGrantContinuity(db, dependencies);
    return { company: company!, connection: connection!, grant: grant!, connector, service, dependencies };
  }
  it("serializes binding handoff behind canonical company deletion without a child lock cycle", async () => {
    const f = await fixture([]);
    const [pending] = await db.update(connectionGrants).set({ providerTenant: {
      ...f.grant.providerTenant, github: { ...f.grant.providerTenant!.github!,
        bindingSync: { id: randomUUID(), removeInstallationIds: ["101"] } },
    } }).where(eq(connectionGrants.id, f.grant.id)).returning();
    let release!: () => void, entered!: (pid: number) => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const companyLocked = new Promise<number>(resolve => { entered = resolve; });
    const transaction = db.transaction.bind(db);
    // Pause after the canonical deletion's actual company lock, before its child writes.
    const spy = vi.spyOn(db, "transaction").mockImplementation(((callback: (tx: unknown) => Promise<unknown>) =>
      transaction(async tx => {
        const select = tx.select.bind(tx);
        tx.select = ((...args: Parameters<typeof select>) => {
          const query = select(...args), from = query.from.bind(query);
          query.from = ((table: unknown) => {
            const builder = from(table as typeof companies);
            if (table === companies) {
              const lock = builder.for.bind(builder);
              builder.for = ((strength: Parameters<typeof lock>[0]) => {
                const locked = lock(strength);
                if (strength === "no key update") {
                  const then = locked.then.bind(locked);
                  locked.then = ((resolve: (rows: unknown) => unknown, reject: (error: unknown) => unknown) => then(async rows => {
                    const [owner] = await tx.execute(sql`select pg_backend_pid() as pid`);
                    entered(Number(owner!.pid)); await gate; return resolve(rows);
                  }, reject)) as typeof locked.then;
                }
                return locked;
              }) as typeof builder.for;
            }
            return builder;
          }) as typeof query.from;
          return query;
        }) as typeof tx.select;
        return callback(tx);
      })) as typeof db.transaction);
    const deletion = deleteCompany(db, f.company.id);
    const deleted = Promise.allSettled([deletion]);
    let handoff: Promise<unknown> | undefined;
    try {
      await companyLocked;
      handoff = f.service.syncGitHubGrantBindings(f.connection, pending!);
      const completed = Promise.allSettled([deletion, handoff]);
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`select pid from pg_stat_activity
          where datname = current_database() and query like '%pg_advisory_xact_lock_shared%'
            and cardinality(pg_blocking_pids(pid)) > 0`);
        expect(waiting).toHaveLength(1);
      }, { timeout: 5_000, interval: 20 });
      release();
      const results = await completed;
      expect(results.map(row => row.status), JSON.stringify(results)).toEqual(["fulfilled", "fulfilled"]);
      expect(await db.select().from(companies).where(eq(companies.id, f.company.id))).toHaveLength(0);
      expect(await db.select().from(connectionGrants).where(eq(connectionGrants.id, f.grant.id))).toHaveLength(0);
      expect(bindings).toHaveLength(0);
    } finally { release(); await deleted; await handoff?.catch(() => {}); spy.mockRestore(); }
  });

  it("finishes deletion while binding admission waits with a one-connection application pool", async () => {
    const f = await fixture([]);
    const [pending] = await db.update(connectionGrants).set({ providerTenant: {
      ...f.grant.providerTenant, github: { ...f.grant.providerTenant!.github!,
        bindingSync: { id: randomUUID(), removeInstallationIds: ["101"] } },
    } }).where(eq(connectionGrants.id, f.grant.id)).returning();
    const single = createDb(databaseUrl ?? temporaryDatabase!.connectionString, { maxConnections: 1 });
    const service = createGitHubGrantContinuity(single, f.dependencies);
    let entered!: () => void, release!: () => void;
    const arrived = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const deletion = deleteCompany(single, f.company.id, async () => { entered(); await gate; });
    const deleted = Promise.allSettled([deletion]);
    let handoff: Promise<unknown> | undefined;
    try {
      await arrived;
      handoff = service.syncGitHubGrantBindings(f.connection, pending!);
      const completed = Promise.allSettled([deletion, handoff]);
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`select pid from pg_stat_activity
          where datname = current_database() and query like '%pg_advisory_xact_lock_shared%'
            and cardinality(pg_blocking_pids(pid)) > 0`);
        expect(waiting).toHaveLength(1);
      }, { timeout: 5_000, interval: 20 });
      release();
      let results: Awaited<typeof completed> | undefined;
      void completed.then(value => { results = value; });
      await vi.waitFor(() => expect(results?.map(row => row.status)).toEqual(["fulfilled", "fulfilled"]), { timeout: 5_000 });
      expect(await db.select().from(companies).where(eq(companies.id, f.company.id))).toHaveLength(0);
      expect(await db.select().from(connectionGrants).where(eq(connectionGrants.id, f.grant.id))).toHaveLength(0);
      expect(bindings).toHaveLength(0);
    } finally {
      release();
      await single.$client.end({ timeout: 1 });
      await deleted;
      await handoff?.catch(() => {});
    }
  });

  it("lets an admitted binding finish before canonical company deletion", async () => {
    const f = await fixture([]);
    const [pending] = await db.update(connectionGrants).set({ providerTenant: {
      ...f.grant.providerTenant, github: { ...f.grant.providerTenant!.github!,
        bindingSync: { id: randomUUID(), removeInstallationIds: ["101"] } },
    } }).where(eq(connectionGrants.id, f.grant.id)).returning();
    heldBindingCompany = f.company.id;
    let release!: () => void;
    bindingGate = new Promise<void>(resolve => { release = resolve; });
    const arrived = new Promise<void>(resolve => { bindingArrived = resolve; });
    const handoff = f.service.syncGitHubGrantBindings(f.connection, pending!);
    const handedOff = Promise.allSettled([handoff]);
    let deletion: Promise<unknown> | undefined;
    try {
      await arrived;
      deletion = deleteCompany(db, f.company.id);
      const deleted = Promise.allSettled([deletion]);
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`select pid from pg_stat_activity
          where datname = current_database() and query like '%pg_advisory_xact_lock(%'
            and cardinality(pg_blocking_pids(pid)) > 0`);
        expect(waiting).toHaveLength(1);
      }, { timeout: 5_000, interval: 20 });
      release();
      expect((await handedOff)[0]!.status).toBe("fulfilled");
      expect((await deleted)[0]!.status).toBe("fulfilled");
      expect(bindings).toEqual([expect.objectContaining({ grantId: f.grant.id, connectionId: f.connection.id, installationId: "101", active: false })]);
      expect(await db.select().from(companies).where(eq(companies.id, f.company.id))).toHaveLength(0);
      expect(await db.select().from(connectionGrants).where(eq(connectionGrants.id, f.grant.id))).toHaveLength(0);
    } finally { release(); await handedOff; await deletion?.catch(() => {}); heldBindingCompany = undefined;
      bindingGate = undefined; bindingArrived = undefined; }
  });

  it.each(["revocation", "revision", "rollback"] as const)("revalidates a late %s after waiting for company admission", async change => {
    const f = await fixture([]), revision = randomUUID();
    const [pending] = await db.update(connectionGrants).set({ providerTenant: {
      ...f.grant.providerTenant, github: { ...f.grant.providerTenant!.github!,
        bindingSync: { id: randomUUID(), removeInstallationIds: ["101"] } },
    } }).where(eq(connectionGrants.id, f.grant.id)).returning();
    let entered!: (pid: number) => void, release!: () => void;
    const locked = new Promise<number>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const mutation = db.transaction(async tx => {
      await tx.select().from(companies).where(eq(companies.id, f.company.id)).for("no key update");
      const [owner] = await tx.execute(sql`select pg_backend_pid() as pid`);
      entered(Number(owner!.pid)); await gate;
      if (change === "revision") await tx.update(connectionGrants).set({ providerTenant: {
        ...pending!.providerTenant, github: { ...pending!.providerTenant!.github!,
          bindingSync: { id: revision, removeInstallationIds: ["202"] } },
      } }).where(eq(connectionGrants.id, f.grant.id));
      else await tx.update(connectionGrants).set({ status: "revoked" }).where(eq(connectionGrants.id, f.grant.id));
      if (change === "rollback") throw new Error("rollback late revocation");
    });
    const mutated = Promise.allSettled([mutation]);
    let handoff: Promise<unknown> | undefined;
    try {
      const ownerPid = await locked;
      handoff = f.service.syncGitHubGrantBindings(f.connection, pending!);
      const handedOff = Promise.allSettled([handoff]);
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`select pid from pg_stat_activity
          where datname = current_database() and query like '%"companies"%' and query like '%for share%'
            and ${ownerPid} = any(pg_blocking_pids(pid))`);
        expect(waiting).toHaveLength(1);
      }, { timeout: 5_000, interval: 20 });
      release();
      expect((await mutated)[0]!.status).toBe(change === "rollback" ? "rejected" : "fulfilled");
      expect((await handedOff)[0]!.status).toBe("fulfilled");
      const [saved] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, f.grant.id));
      if (change === "rollback") {
        expect(bindings).toEqual([expect.objectContaining({ grantId: f.grant.id, installationId: "101", active: false })]);
        expect(saved!.status).toBe("active"); expect(saved!.providerTenant!.github!.bindingSync).toBeUndefined();
      } else {
        expect(bindings).toHaveLength(0);
        if (change === "revocation") expect(saved!.status).toBe("revoked");
        else expect(saved!.providerTenant!.github!.bindingSync).toEqual({ id: revision, removeInstallationIds: ["202"] });
      }
    } finally { release(); await mutated; await handoff?.catch(() => {}); }
  });

});
