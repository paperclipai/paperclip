import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb } from "../packages/db/src/client.js";
import { startEmbeddedPostgresTestDatabase } from "../packages/db/src/test-embedded-postgres.js";
import { beforeTestPostgresShutdown } from "../packages/db/src/test-postgres-owner.js";
import { startTestProcessTree } from "../packages/db/src/test-process-tree.js";

// The owner outlives the Vitest worker. In particular, dropping the files
// from 109 runtime-selection fixtures can outlast an afterAll hook on APFS.
// Database teardown is still awaited and its failure fails the command.
async function runSuite(file: string, urlKey: string, evidence?: string) {
  const cluster = await startEmbeddedPostgresTestDatabase("muse-suite-", { localOnly: true });
  let closing: Promise<void> | undefined;
  const cleanup = () => closing ??= cluster.cleanup();
  try {
    const url = new URL(cluster.connectionString);
    url.pathname = "/postgres";
    const admin = createDb(url.toString(), { maxConnections: 1 });
    try {
      await admin.$client.unsafe("CREATE DATABASE muse_contact_test TEMPLATE paperclip");
    } finally {
      await admin.$client.end();
    }
    url.pathname = "/muse_contact_test";
    const child = startTestProcessTree("pnpm", [
      "exec", "vitest", "run", "--maxWorkers=1", "--retry=0", file,
    ], {
      ...process.env,
      [urlKey]: url.toString(),
      ...(evidence ? { PAPERCLIP_MUSE_CONTACT_ACCEPTANCE_PATH: evidence } : {}),
    });
    const unregister = beforeTestPostgresShutdown({ ...child, afterStop: cleanup });
    try {
      assert.equal(await child.wait(), 0, `Muse suite failed: ${file}`);
    } finally {
      try { await child.stop(); } finally { unregister(); }
    }
  } finally {
    const start = Date.now();
    await cleanup();
    console.log(`Removed disposable PostgreSQL cluster for ${file} in ${Date.now() - start} ms`);
  }
}

if (process.argv[2] === "--runtime") {
  await runSuite("server/src/services/heartbeat/runtime-selection.test.ts", "PAPERCLIP_RUNTIME_SELECTION_TEST_DATABASE_URL");
} else if (process.argv[2] === "--recovery") {
  const directory = await mkdtemp(join(tmpdir(), "muse-recovery-"));
  console.log("Private Muse recovery evidence:", directory);
  for (const suite of ["normal", "restoration"]) {
    const evidence = join(directory, suite + ".json");
    await runSuite(`server/src/__tests__/muse-contact-${suite}-app.postgres.test.ts`,
      "PAPERCLIP_MUSE_CONTACT_NORMAL_TEST_DATABASE_URL", evidence);
    // A skipped file also exits zero. Require actual completion and teardown.
    for (const suffix of suite === "normal" ? [""] : [".permission", ".lifecycle"]) {
      const proof = JSON.parse(await readFile(evidence + suffix + ".cleanup.json", "utf8"));
      assert.ok(proof.passed === true && proof.cleanupErrors === 0 && proof.retainedHome === false
        && proof.appOwnerJoined && proof.rootDbEnded && proof.registeredClientsClosed,
      `Incomplete Muse recovery or cleanup for ${suite}${suffix}`);
    }
  }
} else {
  throw new Error("Expected --runtime or --recovery");
}
