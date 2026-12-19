import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { releaseExitedRuntimeSkillCacheLock, removeRuntimeSkillCache, runtimeSkillCacheLockHolderExited } from "../services/runtime-skill-cache.js";
import { currentControllerProcessStamp } from "../services/controller-process-identity.js";

/** A PID whose process has exited and been reaped. */
async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(child, "exit");
  return child.pid!;
}

const lockStamp = (controller: Record<string, unknown>, token: string = randomUUID()) =>
  Buffer.from(JSON.stringify({ pid: controller.pid, host: os.hostname(), token, controller }));

async function makeWritable(root: string): Promise<void> {
  const stat = await fs.lstat(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return;
  await fs.chmod(root, 0o700);
  for (const item of await fs.readdir(root)) await makeWritable(path.join(root, item));
}

describe("legacy runtime cache cleanup", () => {
  let root: string;
  const skillId = randomUUID();
  beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "runtime-cache-")); });
  afterEach(async () => { await makeWritable(root); await fs.rm(root, { recursive: true, force: true }); });

  it("releases a publication lock at once when its holder provably exited", async () => {
    const namespace = path.join(root, "__runtime_cache_v1__");
    await fs.mkdir(namespace, { recursive: true });
    const pid = await exitedPid();
    const token = randomUUID();
    const stale = lockStamp({ ...currentControllerProcessStamp(), bootId: randomUUID(), pid, processStartedAt: null }, token);
    // The crashed holder's owner file and its hard-linked lock, as older publishers leave them.
    await fs.writeFile(path.join(namespace, `.owner-${token}`), stale);
    await fs.link(path.join(namespace, `.owner-${token}`), path.join(namespace, `${skillId}.lock`));
    const startedAt = Date.now();
    await Promise.all([removeRuntimeSkillCache(root, skillId), removeRuntimeSkillCache(root, skillId)]);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(await fs.readdir(namespace)).not.toContain(`${skillId}.lock`);
  });

  it("takes over a release claim whose claimer exited before removing the stale lock", async () => {
    const namespace = path.join(root, "__runtime_cache_v1__");
    await fs.mkdir(namespace, { recursive: true });
    const dead = { ...currentControllerProcessStamp(), bootId: randomUUID(), processStartedAt: null };
    const token = randomUUID();
    await fs.writeFile(path.join(namespace, `.owner-${token}`), lockStamp({ ...dead, pid: await exitedPid() }, token));
    await fs.link(path.join(namespace, `.owner-${token}`), path.join(namespace, `${skillId}.lock`));
    // The waiter that claimed the stale lock crashed before unlinking it,
    // leaving its claim published from a kept owner file.
    const claimToken = randomUUID();
    await fs.writeFile(path.join(namespace, `.owner-${claimToken}`),
      JSON.stringify({ token: claimToken, controller: { ...dead, pid: await exitedPid() } }));
    await fs.link(path.join(namespace, `.owner-${claimToken}`), path.join(namespace, `${skillId}.lock.released-${token}`));
    const startedAt = Date.now();
    await removeRuntimeSkillCache(root, skillId);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("publishes a release claim only with its complete body", async () => {
    const namespace = path.join(root, "claims");
    await fs.mkdir(namespace);
    const lock = path.join(namespace, "skill.lock");
    const pid = await exitedPid();
    const token = randomUUID();
    await fs.writeFile(path.join(namespace, `.owner-${token}`),
      lockStamp({ ...currentControllerProcessStamp(), bootId: randomUUID(), pid, processStartedAt: null }, token));
    await fs.link(path.join(namespace, `.owner-${token}`), lock);
    const stale = await fs.lstat(lock);
    await releaseExitedRuntimeSkillCacheLock(namespace, lock, { inode: stale.ino, token });
    const claim = await fs.readFile(`${lock}.released-${token}`, "utf8");
    expect(JSON.parse(claim)).toMatchObject({ token: expect.any(String), controller: { pid: process.pid } });
    // The claim keeps an owner file with the same inode, so its inode is never reused.
    const claimInode = (await fs.lstat(`${lock}.released-${token}`)).ino;
    const owners = await Promise.all((await fs.readdir(namespace)).filter(name => name.startsWith(".owner-"))
      .map(async name => (await fs.lstat(path.join(namespace, name))).ino));
    expect(owners).toContain(claimInode);
    await expect(fs.lstat(lock)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("never removes a newer lock for a waiter that read a stale one late", async () => {
    const namespace = path.join(root, "locks");
    await fs.mkdir(namespace);
    const lock = path.join(namespace, "skill.lock");
    const staleToken = randomUUID();
    const liveToken = randomUUID();
    // The stale lock was already released and a live holder took the path.
    await fs.writeFile(path.join(namespace, `.owner-${liveToken}`), lockStamp(currentControllerProcessStamp(), liveToken));
    await fs.link(path.join(namespace, `.owner-${liveToken}`), lock);
    const live = await fs.lstat(lock);
    // Another waiter's claim exists: a late waiter does nothing, even when the
    // live lock happens to reuse the stale inode number.
    await fs.writeFile(`${lock}.released-${staleToken}`, "{}");
    await releaseExitedRuntimeSkillCacheLock(namespace, lock, { inode: live.ino, token: staleToken });
    expect((await fs.lstat(lock)).ino).toBe(live.ino);
    // Without a claim, a different inode keeps the live lock too.
    await releaseExitedRuntimeSkillCacheLock(namespace, lock, { inode: live.ino + 1, token: randomUUID() });
    expect((await fs.lstat(lock)).ino).toBe(live.ino);
  });

  it("never treats age, another host, or a legacy holder as proof that a lock holder exited", async () => {
    const pid = await exitedPid();
    const here = { ...currentControllerProcessStamp(), bootId: randomUUID(), pid, processStartedAt: null };
    expect(await runtimeSkillCacheLockHolderExited(lockStamp(here))).toBe(true);
    expect(await runtimeSkillCacheLockHolderExited(lockStamp({ ...here, hostHash: "another-host" }))).toBe(false);
    expect(await runtimeSkillCacheLockHolderExited(Buffer.from(JSON.stringify({ pid, host: os.hostname() })))).toBe(false);
    expect(await runtimeSkillCacheLockHolderExited(lockStamp({ ...here, pid: process.pid }))).toBe(false);
    expect(await runtimeSkillCacheLockHolderExited(lockStamp(currentControllerProcessStamp()))).toBe(false);
    expect(await runtimeSkillCacheLockHolderExited(Buffer.from("not json"))).toBe(false);
  });

  it("releases a lock whose holder ran in a deployment the platform replaced", async () => {
    // A Railway redeploy starts the server in a new process space, so a PID
    // proof never applies. The platform stopped the earlier deployment, which
    // held the same exclusive volume, before it started this one.
    const railway = { RAILWAY_PROJECT_ID: "project", RAILWAY_ENVIRONMENT_ID: "environment", RAILWAY_SERVICE_ID: "service",
      RAILWAY_DEPLOYMENT_ID: "deployment-new", RAILWAY_VOLUME_ID: "volume", RAILWAY_VOLUME_MOUNT_PATH: "/data" };
    for (const [key, value] of Object.entries(railway)) vi.stubEnv(key, value);
    try {
      const worker = { provider: "railway", projectId: "project", environmentId: "environment", serviceId: "service" };
      const holder = { bootId: randomUUID(), pid: 3, hostHash: "f".repeat(32), processStartedAt: null,
        deployment: { worker: { ...worker, deploymentId: "deployment-old" }, exclusiveVolume: true, volumeId: "volume" } };
      expect(await runtimeSkillCacheLockHolderExited(lockStamp(holder))).toBe(true);
      // Only a replaced deployment on the same exclusive volume is proof.
      const deployment = holder.deployment;
      for (const changed of [{ ...deployment, worker: { ...worker, deploymentId: "deployment-new" } },
        { ...deployment, volumeId: "another-volume" }, { ...deployment, exclusiveVolume: false },
        { ...deployment, worker: { ...worker, serviceId: "another-service", deploymentId: "deployment-old" } }]) {
        expect(await runtimeSkillCacheLockHolderExited(lockStamp({ ...holder, deployment: changed }))).toBe(false);
      }
      const { deployment: _omitted, ...withoutDeployment } = holder;
      expect(await runtimeSkillCacheLockHolderExited(lockStamp(withoutDeployment))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps a lock held when the holder proof stalls or fails", async () => {
    // A distinct holder per case: a still-pending proof is joined by later waits on the same holder.
    const holder = () => ({ bootId: randomUUID(), pid: 3, hostHash: "f".repeat(32), processStartedAt: null });
    const startedAt = Date.now();
    expect(await runtimeSkillCacheLockHolderExited(lockStamp(holder()),
      { timeoutMs: 50, prove: () => new Promise(() => {}) })).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(await runtimeSkillCacheLockHolderExited(lockStamp(holder()),
      { prove: async () => { throw new Error("database unavailable"); } })).toBe(false);
    expect(await runtimeSkillCacheLockHolderExited(lockStamp(holder()),
      { prove: async () => ({ verdict: "gone", reason: "controller_stopped" }) })).toBe(true);
  });

  it("joins a stalled holder proof instead of starting another read on every timeout", async () => {
    const holder = { bootId: randomUUID(), pid: 3, hostHash: "f".repeat(32), processStartedAt: null };
    let settle!: (proof: { verdict: "gone"; reason: "controller_stopped" }) => void;
    const prove = vi.fn(() => new Promise<{ verdict: "gone"; reason: "controller_stopped" }>(resolve => { settle = resolve; }));
    for (let attempt = 0; attempt < 5; attempt++) {
      expect(await runtimeSkillCacheLockHolderExited(lockStamp(holder), { timeoutMs: 10, prove })).toBe(false);
    }
    expect(prove).toHaveBeenCalledTimes(1);
    settle({ verdict: "gone", reason: "controller_stopped" });
    expect(await runtimeSkillCacheLockHolderExited(lockStamp(holder), { timeoutMs: 1_000, prove })).toBe(true);
    // A settled proof is not reused: the next wait asks again.
    await new Promise(resolve => setImmediate(resolve));
    const fresh = vi.fn(async () => ({ verdict: "alive" as const, reason: "controller_lease_held" as const }));
    expect(await runtimeSkillCacheLockHolderExited(lockStamp(holder), { prove: fresh })).toBe(false);
    expect(fresh).toHaveBeenCalledTimes(1);
  });

  it("removes read-only legacy files and holds the old lock through deletion", async () => {
    const namespace = path.join(root, "__runtime_cache_v1__");
    const previous = path.join(namespace, skillId, "snapshot", "files");
    await fs.mkdir(previous, { recursive: true });
    await fs.writeFile(path.join(previous, "SKILL.md"), "historical", { mode: 0o444 });
    await fs.chmod(previous, 0o555);
    const lock = path.join(namespace, `${skillId}.lock`);
    await removeRuntimeSkillCache(root, skillId, async () => {
      expect((await fs.stat(lock)).isFile()).toBe(true);
      await expect(fs.stat(previous)).rejects.toMatchObject({ code: "ENOENT" });
    });
    await expect(fs.stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects traversal and symlink ancestors before committing deletion", async () => {
    const commit = vi.fn();
    await expect(removeRuntimeSkillCache(root, "../escape", commit)).rejects.toThrow("Invalid runtime skill ID");
    const outside = await fs.mkdtemp(path.join(root, "outside-"));
    await fs.symlink(outside, path.join(root, "__runtime_cache_v1__"));
    await expect(removeRuntimeSkillCache(root, skillId, commit)).rejects.toThrow("Unsafe");
    expect(commit).not.toHaveBeenCalled();
    expect(await fs.readdir(outside)).toEqual([]);
  });
});
