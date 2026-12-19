import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, heartbeatRuns, createDb } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import {
  removeRuntimeAssetTree,
  runtimeAssetRetention,
  RUNTIME_ASSET_RETENTION_MS,
  withRuntimeAssetUse,
} from "../services/native-runtime/runtime-asset-retention.js";

const ASSETS = () => path.join(resolvePaperclipInstanceRoot(), "runtime-context-assets");

async function publishExpiredAsset() {
  const digest = randomBytes(32).toString("hex");
  const bundle = path.join(ASSETS(), "bundles", digest);
  const manifest = path.join(ASSETS(), "manifests", `${digest}.json`);
  await fs.mkdir(bundle, { recursive: true });
  await fs.mkdir(path.dirname(manifest), { recursive: true });
  await fs.writeFile(path.join(bundle, "SKILL.md"), "# expired\n");
  await fs.writeFile(manifest, JSON.stringify({ digest }));
  const old = new Date(Date.now() - RUNTIME_ASSET_RETENTION_MS - 60_000);
  await fs.utimes(manifest, old, old);
  await fs.utimes(bundle, old, old);
  return { digest, bundle, manifest };
}

describe("runtime asset retention pin-read hold", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let pinReads = 0;
  let countingDb: ReturnType<typeof createDb>;
  let home: string;
  const previousHome = process.env.PAPERCLIP_HOME;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("runtime-asset-retention-");
    db = createDb(database.connectionString, { maxConnections: 6 });
    home = await fs.mkdtemp(path.join(os.tmpdir(), "runtime-asset-retention-"));
    process.env.PAPERCLIP_HOME = home;
    countingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "select")
          return (...args: Parameters<typeof target.select>) => {
            pinReads++;
            return target.select(...args);
          };
        return Reflect.get(target, prop, receiver);
      },
    });
  }, 90_000);
  afterEach(async () => {
    vi.useRealTimers();
    process.env.PAPERCLIP_HOME = home;
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });
  afterAll(async () => {
    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = previousHome;
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
    if (home) await removeRuntimeAssetTree(home);
  });

  it("holds the pin read for one lease after an inconclusive pass and deletes nothing", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Retention hold", issuePrefix: `R${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Holder" });
    await db.insert(heartbeatRuns).values(
      Array.from({ length: 1001 }, () => ({
        id: randomUUID(), companyId, agentId, status: "running", runtimeMode: "native",
      })),
    );
    const asset = await publishExpiredAsset();

    const retention = runtimeAssetRetention(countingDb);
    const signal = new AbortController().signal;
    vi.useFakeTimers({ toFake: ["Date"] });

    pinReads = 0;
    await retention.tick(signal);
    expect(pinReads).toBe(1);
    // Three passes in a row send the pin read once and delete nothing.
    await retention.tick(signal);
    await retention.tick(signal);
    expect(pinReads).toBe(1);
    await expect(fs.lstat(asset.manifest)).resolves.toBeTruthy();
    await expect(fs.lstat(asset.bundle)).resolves.toBeTruthy();

    // A pass after the hold sends it again; still inconclusive, still deleting nothing.
    vi.setSystemTime(Date.now() + 60 * 60_000 + 1);
    await retention.tick(signal);
    expect(pinReads).toBe(2);
    await expect(fs.lstat(asset.manifest)).resolves.toBeTruthy();

    // Once the pins resolve, the next pass sends the read and deletes.
    await db.delete(heartbeatRuns);
    vi.setSystemTime(Date.now() + 60 * 60_000 + 1);
    await retention.tick(signal);
    expect(pinReads).toBe(3);
    await expect(fs.lstat(asset.manifest)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(asset.bundle)).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);

  it("sends no SQL when nothing has expired", async () => {
    await fs.mkdir(ASSETS(), { recursive: true });
    const retention = runtimeAssetRetention(countingDb);
    pinReads = 0;
    await retention.tick(new AbortController().signal);
    await retention.tick(new AbortController().signal);
    expect(pinReads).toBe(0);
    expect(await fs.lstat(ASSETS()).catch(() => null)).toBeTruthy();
  });

  it("still refreshes the hourly access lease while the hold is up", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Lease under hold", issuePrefix: `R${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Lessee" });
    await db.insert(heartbeatRuns).values(
      Array.from({ length: 1001 }, () => ({
        id: randomUUID(), companyId, agentId, status: "running", runtimeMode: "native",
      })),
    );
    // A stays expired so every pass has a deletion candidate; B is used.
    const expired = await publishExpiredAsset();
    const used = await publishExpiredAsset();

    vi.useFakeTimers({ toFake: ["Date"] });
    const retention = runtimeAssetRetention(countingDb);
    pinReads = 0;
    await retention.tick(new AbortController().signal);
    expect(pinReads).toBe(1);

    // A use inside the hold still writes its access lease, and the pass it
    // wakes scans the filesystem but sends no SQL.
    let locked = false;
    await withRuntimeAssetUse(used.digest, async (l) => { locked = l; });
    expect(locked).toBe(true);
    const after = await fs.lstat(used.manifest);
    expect(after.mtimeMs).toBeGreaterThan(Date.now() - 60_000);
    pinReads = 0;
    await retention.tick(new AbortController().signal);
    expect(pinReads).toBe(0);
    await expect(fs.lstat(expired.manifest)).resolves.toBeTruthy();
  }, 60_000);
});
