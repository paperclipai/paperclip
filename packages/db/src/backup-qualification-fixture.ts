// The parent owns cluster files and shutdown, even if its workload is killed.
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepareEmbeddedPostgresNativeRuntime } from "./embedded-postgres-native.js";
const require = createRequire(new URL("../package.json", import.meta.url));

type Cluster = { work: string; data: string; pgCtl: string; port: number };
type CommandResult = { code: number | null; stdout: string; stderr: string };

function command(file: string, args: string[], options: {
  timeoutMs: number; signal?: AbortSignal; ipc?: boolean; started?: (child: ChildProcess) => void;
}): Promise<CommandResult> {
  options.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { detached: process.platform !== "win32",
      stdio: options.ipc ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    let failure: unknown;
    const kill = () => {
      if (!child.pid) return;
      try {
        if (process.platform === "win32") child.kill("SIGKILL");
        else process.kill(-child.pid, "SIGKILL");
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") failure ??= error; }
    };
    const abort = () => { failure ??= options.signal?.reason ?? new Error("Fixture cancelled"); kill(); };
    const timer = setTimeout(() => { failure ??= new Error(`Fixture command deadline: ${path.basename(file)}`); kill(); }, options.timeoutMs);
    const collect = (chunk: Buffer, stream: "stdout" | "stderr") => {
      if (stream === "stdout") stdout += chunk; else stderr += chunk;
      if (stdout.length + stderr.length > 1024 * 1024) { failure ??= new Error("Fixture output limit"); kill(); }
    };
    child.stdout!.on("data", chunk => collect(chunk, "stdout"));
    child.stderr!.on("data", chunk => collect(chunk, "stderr"));
    child.on("error", error => { failure ??= error; });
    child.once("close", code => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      if (failure || code !== 0) kill(); // Reap remaining owned descendants too.
      if (failure) reject(failure); else resolve({ code, stdout, stderr });
    });
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    try { options.started?.(child); } catch (error) { failure ??= error; kill(); }
  });
}

async function stopped(cluster: Cluster): Promise<boolean> {
  const result = await command(cluster.pgCtl, ["-D", cluster.data, "status"], { timeoutMs: 2000 });
  if (result.code === 3) return true;
  if (result.code === 0) return false;
  throw new Error(`Cannot confirm fixture PostgreSQL status (${result.code}): ${result.stderr}`);
}

async function shutdown(cluster: Cluster): Promise<void> {
  if (await stopped(cluster)) return;
  for (const mode of ["fast", "immediate"]) {
    await command(cluster.pgCtl, ["-D", cluster.data, "-m", mode, "-t", "3", "-w", "stop"], { timeoutMs: 5000 }).catch(() => {});
    if (await stopped(cluster)) return;
  }
  throw new Error(`Owned PostgreSQL did not stop; retained ${cluster.work}`);
}

export async function runBackupQualification(options: {
  scratchRoot: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  workerMode?: "wait";
  workerTimeoutMs?: number;
  onWorkerSpawn?: (pid: number) => void;
  onStarted?: (cluster: Cluster) => void;
  onWorkerReady?: (cluster: Cluster, pid: number) => void;
}): Promise<Record<string, unknown>> {
  await prepareEmbeddedPostgresNativeRuntime();
  const nativeRequire = createRequire(require.resolve("embedded-postgres"));
  const native = await import(pathToFileURL(nativeRequire.resolve(`@embedded-postgres/${process.platform}-${process.arch}`)).href);
  const bin = process.env.PAPERCLIP_TEST_POSTGRES_BIN ?? path.dirname(native.pg_ctl);
  const work = fs.mkdtempSync(path.join(options.scratchRoot, "backup-publication-"));
  const data = path.join(work, "db");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Fixture deadline exceeded")), options.timeoutMs ?? 60000);
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  let startupAttempted = false;
  let cluster: Cluster | undefined;
  let failure: unknown;
  try {
    const port = await new Promise<number>((resolve, reject) => {
      const server = net.createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const port = (server.address() as net.AddressInfo).port;
        server.close(() => resolve(port));
      });
    });
    if ([5432, 54329, 54330].includes(port)) throw new Error("Reserved fixture port");
    cluster = { work, data, pgCtl: path.join(bin, "pg_ctl"), port };
    const init = await command(path.join(bin, "initdb"), ["-D", data, "-U", "fixture", "-A", "trust", "--encoding=UTF8", "--locale=C"], { timeoutMs: 15000, signal });
    if (init.code !== 0) throw new Error(`Fixture initdb failed: ${init.stderr}`);
    startupAttempted = true; // pg_ctl can fail after launching the server.
    const start = await command(cluster.pgCtl, ["-D", data, "-l", path.join(work, "postgres.log"), "-o", `-p ${port} -h 127.0.0.1 -c unix_socket_directories=''`, "-t", "10", "-w", "start"], { timeoutMs: 15000, signal });
    if (start.code !== 0) throw new Error(`Fixture startup failed: ${start.stderr}`);
    options.onStarted?.(cluster);
    const owned = cluster;
    const result = await command(process.execPath, ["--import", require.resolve("tsx/esm"),
      fileURLToPath(new URL("../scripts/backup-publication-worker.mts", import.meta.url))], {
      timeoutMs: options.workerTimeoutMs ?? options.timeoutMs ?? 60000, signal, ipc: true,
      started(child) {
        options.onWorkerSpawn?.(child.pid!);
        child.once("message", () => {
          try { options.onWorkerReady?.(owned, child.pid!); } catch (error) { controller.abort(error); }
        });
        child.send({ work, port, mode: options.workerMode });
      },
    });
    if (result.code !== 0) throw new Error(`Fixture worker failed (${result.code}): ${result.stderr}`);
    return JSON.parse(result.stdout);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    clearTimeout(timer);
    try {
      if (startupAttempted && cluster) await shutdown(cluster);
    } catch (cleanupError) {
      // Never remove cluster files without confirmed shutdown.
      throw new AggregateError([failure, cleanupError].filter(Boolean), `Fixture cleanup failed; retained ${work}`);
    }
    fs.rmSync(work, { recursive: true, force: true });
  }
}
