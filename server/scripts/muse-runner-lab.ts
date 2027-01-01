/** Local-only two-way acceptance with the normal application, PostgreSQL and
 * Runner daemon. The synthetic operator session and receiver never leave loopback. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { createServer, request } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeTestPostgresShutdown } from "../../packages/db/src/test-postgres-owner.js";
import { startTestProcessTree } from "../../packages/db/src/test-process-tree.js";
import { removeTestHome } from "../../tests/helpers/remove-test-home.js";

const home = await mkdtemp(join(tmpdir(), "paperclip-muse-workflow-"));
const evidence = await mkdtemp(join(tmpdir(), "muse-workflow-evidence-"));
console.log("Private Muse workflow evidence:", evidence);
// This script runs in a dedicated child. Never load a developer's instance,
// cloud configuration, provider keys, database, or personal Runner state.
for (const key of Object.keys(process.env)) {
  if (!["PATH", "TMPDIR", "LANG", "LC_ALL", "USER", "LOGNAME", "SHELL", "SystemRoot"].includes(key)) delete process.env[key];
}
const origin = "https://muse-loopback.paperclip.test";
const instance = "muse-" + randomUUID().slice(0, 8);
Object.assign(process.env, {
  HOME: home, PAPERCLIP_HOME: home, PAPERCLIP_CONFIG: join(home, "config.json"),
  PAPERCLIP_IN_WORKTREE: "true", PAPERCLIP_INSTANCE_ID: instance,
  PAPERCLIP_SECRETS_MASTER_KEY: randomBytes(32).toString("base64"),
  PAPERCLIP_AGENT_JWT_SECRET: randomBytes(32).toString("hex"),
  PAPERCLIP_PUBLIC_URL: origin, PAPERCLIP_AUTH_PUBLIC_BASE_URL: origin,
  PAPERCLIP_RUNNER_BINARY: resolve("packages/paperclip-runner/dist/bin/paperclip-runnerd"),
});

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  return address.port;
}
async function close(server?: Server) {
  if (!server?.listening) return;
  server.closeAllConnections();
  await new Promise<void>((done, reject) => server.close(err => err ? reject(err) : done()));
}

async function exercise() {
  const { createDb, closeRegisteredClients, startEmbeddedPostgresTestDatabase, authUsers, companies, instanceUserRoles } = await import("@paperclipai/db");
  const { migrateCloudConfiguration } = await import("../src/services/cloud-configuration-migration.js");
  const { initializeAdapterSettings } = await import("../src/services/adapter-settings.js");
  const { initializeCloudRuntimeConfig } = await import("../src/services/cloud-runtime-config.js");
  const { instanceSettingsService } = await import("../src/services/instance-settings.js");
  const { accessService } = await import("../src/services/access.js");
  const { createStorageService } = await import("../src/storage/service.js");
  const { createLocalDiskStorageProvider } = await import("../src/storage/local-disk-provider.js");
  const { createPaperclipHttpServer } = await import("../src/http/server.js");
  const { createApp } = await import("../src/app.js");
  const companyId = randomUUID(), userId = randomUUID();
  const operator = { id: userId, name: "Local Muse operator", email: userId + "@example.test", createdAt: new Date(), updatedAt: new Date() };
  const cookie = "muse-smoke=" + randomBytes(32).toString("hex");
  const cert = join(home, "tls.crt"), key = join(home, "tls.key"), auth = join(home, "operator.json");
  // The board enforces HTTPS origins. Trust this one certificate only in
  // the disposable peer, without changing the host trust store.
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-days", "1", "-nodes",
    "-keyout", key, "-out", cert, "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  const ca = await readFile(cert);
  const board = createServer({ cert: ca, key: await readFile(key) });
  const cluster = await startEmbeddedPostgresTestDatabase("muse-workflow-", { localOnly: true });
  const db = createDb(cluster.connectionString);
  let app: Awaited<ReturnType<typeof createApp>> | undefined, runtime: Server | undefined;
  try {
    const port = await listen(board);
    const base = "https://127.0.0.1:" + port;
    process.env.PAPERCLIP_API_URL = base;
    await migrateCloudConfiguration(db);
    await initializeAdapterSettings(db);
    await initializeCloudRuntimeConfig(db);
    await db.insert(authUsers).values(operator);
    await db.insert(instanceUserRoles).values({ userId, role: "instance_admin" });
    await db.insert(companies).values({ id: companyId, name: "Local Muse acceptance", issuePrefix: "MQL", requireBoardApprovalForNewAgents: false });
    const access = accessService(db);
    await access.ensureMembership(companyId, "user", userId, "owner", "active");
    await access.ensureRoleDefaultGrants(companyId, userId, "owner", userId);
    await instanceSettingsService(db).updateExperimental({ enableMuse: true, enableNativeRunner: true, enableWorktreeRunExecution: true });
    app = await createApp(db, {
      uiMode: "none", serverPort: port, storageService: createStorageService(createLocalDiskStorageProvider(join(home, "objects"))),
      deploymentMode: "authenticated", deploymentExposure: "private", bindHost: "127.0.0.1",
      allowedHostnames: [new URL(origin).hostname], authPublicBaseUrl: origin, authReady: true,
      companyDeletionEnabled: false, managedPluginAutoInstall: [],
      decisionServiceOptions: { wakeOriginAgent: async () => { throw new Error("Unexpected Decision wake in Muse lab"); } },
      resolveSession: async req => req.get("cookie") === cookie ? { session: { id: "muse-lab", userId }, user: operator } : null,
    });
    board.on("request", app);
    runtime = createPaperclipHttpServer(app, { apiUrl: base });
    await listen(runtime);
    await app.locals.bundledPluginsStartup;
    const agentId = await new Promise<string>((done, reject) => {
      const invite = request(base + "/api/companies/" + companyId + "/muse-invitations", {
        ca, method: "POST", signal: AbortSignal.timeout(30_000), headers: { Cookie: cookie, Origin: base, "Content-Type": "application/json" },
      }, async response => {
        try {
          assert.equal(response.statusCode, 200, "Local Muse invitation failed");
          let data = "";
          for await (const chunk of response) data += chunk;
          done(JSON.parse(data).agent.id);
        } catch (err) { reject(err); }
      });
      invite.on("error", reject);
      invite.end(JSON.stringify({ name: "Local Muse qualification", role: "Synthetic workflow tests" }));
    });
    await writeFile(auth, JSON.stringify({ base, companyId, userId, cookie }), { flag: "wx", mode: 0o600 });
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const child = startTestProcessTree(process.execPath, [
      "--import", "./server/node_modules/tsx/dist/loader.mjs", "server/scripts/muse-runner-smoke.ts", "--run", "--bidirectional",
      "--base", base, "--company", companyId, "--agent", agentId, "--instance", instance, "--server-source-sha", sha,
      "--auth-file", auth, "--evidence-dir", evidence,
    ], { ...process.env, NODE_EXTRA_CA_CERTS: cert });
    const unregister = beforeTestPostgresShutdown(child);
    try {
      assert.equal(await child.wait(), 0, "Muse workflow failed. Inspect the private evidence directory.");
    } finally {
      try { await child.stop(); } finally { unregister(); }
    }
    const result = JSON.parse(await readFile(join(evidence, "evidence.json"), "utf8"));
    assert.ok(result.passed && result.cleanup.normalAuthorityRevoked && result.cleanup.syntheticDetectorStopped
      && !result.cleanup.requiresOperatorReview && result.cleanup.nativeEffectsUnknown === false, "Incomplete Muse workflow cleanup");
  } finally {
    try {
      await Promise.all([close(runtime), close(board)]);
      await app?.locals.paperclipShutdown();
    } finally {
      try {
        await db.$client.end({ timeout: 2 });
        await closeRegisteredClients(cluster.connectionString, { scope: "database" });
      } finally {
        await cluster.cleanup();
      }
    }
  }
}
try {
  await exercise();
} finally {
  removeTestHome(home);
}
