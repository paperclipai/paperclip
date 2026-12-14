import path from "node:path";
import os from "node:os";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertArchiveSafe,
  READ_CHUNK_BYTES,
  syncIn,
  syncOut,
  UPLOAD_BATCH_BYTES,
  type SyncTransport,
} from "./file-sync.js";

// A local stand-in for a box: scripts run under the host's bash against real
// temp directories, uploads are file copies, and ranged reads read the file.
// This exercises the real shell scripts and host tar paths end to end.
interface Recorder {
  scripts: string[];
  uploads: Array<Array<{ localPath: string; remotePath: string; size: number }>>;
  reads: Array<{ remotePath: string; offset: number; length: number }>;
}

function localTransport(overrides: Partial<SyncTransport> = {}): SyncTransport & Recorder {
  const recorder: Recorder = { scripts: [], uploads: [], reads: [] };
  const transport: SyncTransport = {
    exec: (script) => new Promise((resolve, reject) => {
      recorder.scripts.push(script);
      const child = spawn("bash", ["-c", script], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      child.once("error", reject);
      child.once("close", (code) => resolve({ exitCode: code ?? -1, stdout, stderr }));
    }),
    upload: async (files) => {
      const batch = [];
      for (const file of files) {
        await fs.mkdir(path.dirname(file.remotePath), { recursive: true });
        await fs.copyFile(file.localPath, file.remotePath);
        batch.push({ ...file, size: (await fs.stat(file.localPath)).size });
      }
      recorder.uploads.push(batch);
    },
    readRange: async (remotePath, offset, length) => {
      recorder.reads.push({ remotePath, offset, length });
      const handle = await fs.open(remotePath, "r");
      try {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, offset);
        return buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    },
  };
  return Object.assign(recorder, transport, overrides);
}

const base = { driverKey: "upstash-box", companyId: "c", environmentId: "e", config: {}, lease: { providerLeaseId: "box-1" } };
const hostTarIsGnu = !execFileSync("tar", ["--version"]).toString().includes("bsdtar");

let temp: string;
let remote: string; // the "box" workspace root (remoteCwd)
let host: string;

beforeEach(async () => {
  temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "upstash-sync-test-")));
  remote = path.join(temp, "box", "workspace");
  host = path.join(temp, "host");
  await fs.mkdir(remote, { recursive: true });
  await fs.mkdir(host, { recursive: true });
});

afterEach(async () => {
  await fs.rm(temp, { recursive: true, force: true });
});

async function scratchLeft(t: Recorder): Promise<string[]> {
  const names = new Set<string>();
  for (const script of t.scripts) for (const match of script.matchAll(/\/tmp\/(\.paperclip-upload-[0-9a-f-]{36})/g)) names.add(match[1]);
  const left: string[] = [];
  for (const name of names) if (await fs.lstat(path.join("/tmp", name)).then(() => true, () => false)) left.push(name);
  return left;
}

async function mode(file: string): Promise<number> {
  return (await fs.stat(file)).mode & 0o777;
}

async function makeTree(root: string): Promise<void> {
  await fs.mkdir(path.join(root, "nested", "deep"), { recursive: true });
  await fs.mkdir(path.join(root, "node_modules"), { recursive: true });
  await fs.writeFile(path.join(root, "keep.txt"), "hello");
  await fs.writeFile(path.join(root, "secret"), "s3cr3t", { mode: 0o600 });
  await fs.chmod(path.join(root, "secret"), 0o600);
  await fs.writeFile(path.join(root, "nested", "deep", "bin.dat"), Buffer.from([0, 255, 10, 13, 128]));
  await fs.writeFile(path.join(root, "node_modules", "skip"), "ignored");
  await fs.writeFile(path.join(root, "._appledouble"), "ignored");
  await fs.symlink("keep.txt", path.join(root, "link"));
}

describe("syncIn", () => {
  it("lands a binary file mapping with its mode through a same-directory temp and atomic rename", async () => {
    const t = localTransport();
    const source = path.join(host, "secret.bin");
    const bytes = randomBytes(4096);
    await fs.writeFile(source, bytes);
    const target = path.join(remote, "auth", "secret.bin");
    const result = await syncIn(t, { ...base, operations: [{ operationId: "op-1", files: [
      { sourcePath: source, targetPath: target, kind: "file", mode: 0o600 },
    ] }] }, remote);
    expect(result).toEqual({ operations: [{ operationId: "op-1", filesTransferred: 1, bytesTransferred: 4096 }] });
    expect((await fs.readFile(target)).equals(bytes)).toBe(true);
    expect(await mode(target)).toBe(0o600);
    const placement = t.scripts.find((script) => script.includes("mv -f"))!;
    // chmod on the temp comes before the rename onto the target.
    expect(placement.indexOf("chmod 600")).toBeLessThan(placement.lastIndexOf('mv -f -- "$_pc_tmp" "$_pc_t"'));
    expect(placement).toContain('_pc_tmp="$_pc_dir"/\'.paperclip-upload-');
    expect(await fs.readdir(path.join(remote, "auth"))).toEqual(["secret.bin"]);
    expect(await scratchLeft(t)).toEqual([]);
    expect(t.uploads).toHaveLength(1);
  });

  it("replaces a directory target, keeping files, modes inside it, symlinks and nesting, honoring excludes", async () => {
    const t = localTransport();
    const source = path.join(host, "src");
    await makeTree(source);
    const target = path.join(remote, "project");
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, "stale"), "old");
    const result = await syncIn(t, { ...base, operations: [{ operationId: "dir", files: [
      { sourcePath: source, targetPath: target, kind: "directory", exclude: ["node_modules"] },
    ] }] }, remote);
    expect((await fs.readdir(target)).sort()).toEqual(["keep.txt", "link", "nested", "secret"]);
    expect(await fs.readFile(path.join(target, "keep.txt"), "utf8")).toBe("hello");
    expect(await mode(path.join(target, "secret"))).toBe(0o600);
    expect(await fs.readlink(path.join(target, "link"))).toBe("keep.txt");
    expect((await fs.readFile(path.join(target, "nested", "deep", "bin.dat"))).equals(Buffer.from([0, 255, 10, 13, 128]))).toBe(true);
    expect(result.operations[0].filesTransferred).toBe(4);
    expect(await scratchLeft(t)).toEqual([]);
  });

  it("dereferences symlinks to bytes when followSymlinks is true (tar -h)", async () => {
    const t = localTransport();
    const source = path.join(host, "src");
    await makeTree(source);
    const target = path.join(remote, "project");
    await syncIn(t, { ...base, operations: [{ operationId: "dir", files: [
      { sourcePath: source, targetPath: target, kind: "directory", followSymlinks: true },
    ] }] }, remote);
    expect((await fs.lstat(path.join(target, "link"))).isSymbolicLink()).toBe(false);
    expect(await fs.readFile(path.join(target, "link"), "utf8")).toBe("hello");
  });

  it("syncs an empty directory and a directory mapping onto the workspace root", async () => {
    const t = localTransport();
    const empty = path.join(host, "empty");
    await fs.mkdir(empty);
    await fs.writeFile(path.join(remote, "old"), "x");
    await syncIn(t, { ...base, operations: [{ operationId: "root", files: [
      { sourcePath: empty, targetPath: remote, kind: "directory" },
    ] }] }, remote);
    expect(await fs.readdir(remote)).toEqual([]);
  });

  it("splits a piece larger than one upload batch and re-joins it in the box", async () => {
    const t = localTransport();
    const source = path.join(host, "big.bin");
    const bytes = randomBytes(UPLOAD_BATCH_BYTES + 1234);
    await fs.writeFile(source, bytes);
    const small = path.join(host, "small.txt");
    await fs.writeFile(small, "small");
    await syncIn(t, { ...base, operations: [{ operationId: "big", files: [
      { sourcePath: source, targetPath: path.join(remote, "big.bin"), kind: "file" },
      { sourcePath: small, targetPath: path.join(remote, "small.txt"), kind: "file" },
    ] }] }, remote);
    expect((await fs.readFile(path.join(remote, "big.bin"))).equals(bytes)).toBe(true);
    expect(await fs.readFile(path.join(remote, "small.txt"), "utf8")).toBe("small");
    for (const batch of t.uploads) expect(batch.reduce((sum, file) => sum + file.size, 0)).toBeLessThanOrEqual(UPLOAD_BATCH_BYTES);
    expect(t.uploads.length).toBeGreaterThanOrEqual(2);
    expect(await scratchLeft(t)).toEqual([]);
  });

  it("transfers paths with spaces, quotes and shell metacharacters literally", async () => {
    const t = localTransport();
    const source = path.join(host, "it's $(x) `y`.txt");
    await fs.writeFile(source, "q");
    const target = path.join(remote, "a dir; rm -rf /", "it's $(x) `y`.txt");
    await syncIn(t, { ...base, operations: [{ operationId: "q", files: [{ sourcePath: source, targetPath: target, kind: "file" }] }] }, remote);
    expect(await fs.readFile(target, "utf8")).toBe("q");
  });

  it("replaces a symlink-to-directory file target with the file instead of moving into the directory", async () => {
    const t = localTransport();
    await fs.mkdir(path.join(remote, "dir"));
    await fs.symlink("dir", path.join(remote, "target"));
    const source = path.join(host, "f");
    await fs.writeFile(source, "file");
    await syncIn(t, { ...base, operations: [{ operationId: "f", files: [{ sourcePath: source, targetPath: path.join(remote, "target"), kind: "file" }] }] }, remote);
    expect(await fs.readFile(path.join(remote, "target"), "utf8")).toBe("file");
    expect(await fs.readdir(path.join(remote, "dir"))).toEqual([]);
  });

  it("rejects a target whose parent is a sandbox symlink escaping the root, writing nothing outside", async () => {
    const t = localTransport();
    const outside = path.join(temp, "outside");
    await fs.mkdir(outside);
    await fs.symlink(outside, path.join(remote, "escape"));
    const source = path.join(host, "f");
    await fs.writeFile(source, "x");
    await expect(syncIn(t, { ...base, operations: [{ operationId: "esc", files: [
      { sourcePath: source, targetPath: path.join(remote, "escape", "sub", "f"), kind: "file" },
    ] }] }, remote)).rejects.toThrow(/exit 42/);
    expect(await fs.readdir(outside)).toEqual([]);
    expect(await scratchLeft(t)).toEqual([]);
  });

  it("removes the box scratch when the upload fails", async () => {
    const t = localTransport();
    t.upload = async (files) => {
      await fs.mkdir(path.dirname(files[0].remotePath), { recursive: true });
      await fs.writeFile(files[0].remotePath, "partial");
      throw new Error("upload interrupted");
    };
    const source = path.join(host, "f");
    await fs.writeFile(source, "x");
    const target = path.join(remote, "f");
    await expect(syncIn(t, { ...base, operations: [{ operationId: "u", files: [{ sourcePath: source, targetPath: target, kind: "file" }] }] }, remote))
      .rejects.toThrow("upload interrupted");
    await expect(fs.stat(target)).rejects.toThrow();
    expect(t.scripts.some((script) => script.startsWith("rm -rf -- '/tmp/.paperclip-upload-"))).toBe(true);
    expect(await scratchLeft(t)).toEqual([]);
  });

  it("runs post-upload commands verbatim, in order, in their cwd, and stops at the first failure", async () => {
    const t = localTransport();
    const project = path.join(remote, "project");
    const log = path.join(remote, "log");
    const source = path.join(host, "src");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a"), "a");
    const first = `printf '%s|' "$(basename "$PWD")" >> ${log}`;
    await expect(syncIn(t, { ...base, operations: [{ operationId: "cmd", files: [
      { sourcePath: source, targetPath: project, kind: "directory" },
    ], postUploadCommands: [
      { command: first, cwd: project },
      { command: `test -f a && printf 'second|' >> ${log}; exit 7` },
      { command: `printf 'never' >> ${log}` },
    ] }] }, remote)).rejects.toThrow(/post-upload command failed \(exit 7\)/);
    expect(await fs.readFile(log, "utf8")).toBe("project|");
    expect(t.scripts.some((script) => script.includes(`exec /bin/sh -c '${first.replace(/'/g, `'"'"'`)}'`))).toBe(true);
  });

  it("issues no exec for an operation without files or commands", async () => {
    const t = localTransport();
    const result = await syncIn(t, { ...base, operations: [{ operationId: "none", files: [] }] }, remote);
    expect(result.operations).toEqual([{ operationId: "none", filesTransferred: 0, bytesTransferred: 0 }]);
    expect(t.scripts).toEqual([]);
  });

  it("runs concurrent syncs on one box with separate scratch names", async () => {
    const t = localTransport();
    const sources = await Promise.all([0, 1, 2, 3].map(async (index) => {
      const dir = path.join(host, `src${index}`);
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, "f"), String(index));
      return dir;
    }));
    await Promise.all(sources.map((source, index) => syncIn(t, { ...base, operations: [{ operationId: `c${index}`, files: [
      { sourcePath: source, targetPath: path.join(remote, `t${index}`), kind: "directory" },
    ] }] }, remote)));
    for (const index of [0, 1, 2, 3]) expect(await fs.readFile(path.join(remote, `t${index}`, "f"), "utf8")).toBe(String(index));
    const scratch = new Set(t.uploads.map((batch) => path.dirname(batch[0].remotePath)));
    expect(scratch.size).toBe(4);
  });
});

describe("syncOut", () => {
  it("pulls a file larger than one read chunk with exact bytes and the requested mode", async () => {
    const t = localTransport();
    const bytes = randomBytes(READ_CHUNK_BYTES * 2 + 77);
    await fs.writeFile(path.join(remote, "big.bin"), bytes);
    const target = path.join(host, "out", "big.bin");
    const result = await syncOut(t, { ...base, operations: [{ operationId: "f", files: [
      { sourcePath: path.join(remote, "big.bin"), targetPath: target, kind: "file", mode: 0o600 },
    ] }] }, remote);
    expect((await fs.readFile(target)).equals(bytes)).toBe(true);
    expect(await mode(target)).toBe(0o600);
    expect(result.operations[0]).toEqual({ operationId: "f", filesTransferred: 1, bytesTransferred: bytes.length });
    expect(t.reads.length).toBe(3);
    for (const read of t.reads) expect(read.length).toBeLessThanOrEqual(READ_CHUNK_BYTES);
    expect(await fs.readdir(path.join(host, "out"))).toEqual(["big.bin"]);
    expect(await scratchLeft(t)).toEqual([]);
  });

  it("never replaces an existing host file when a read fails mid-transfer, and leaves no temp", async () => {
    const t = localTransport();
    await fs.writeFile(path.join(remote, "f"), randomBytes(READ_CHUNK_BYTES + 10));
    const target = path.join(host, "f");
    await fs.writeFile(target, "original");
    const read = t.readRange;
    t.readRange = async (remotePath, offset, length) => {
      if (offset > 0) throw new Error("connection lost");
      return read(remotePath, offset, length);
    };
    await expect(syncOut(t, { ...base, operations: [{ operationId: "f", files: [
      { sourcePath: path.join(remote, "f"), targetPath: target, kind: "file" },
    ] }] }, remote)).rejects.toThrow("connection lost");
    expect(await fs.readFile(target, "utf8")).toBe("original");
    expect(await fs.readdir(host)).toEqual(["f"]);
    expect(await scratchLeft(t)).toEqual([]);
  });

  it("writes each chunk as it arrives, so a slow first read holds no later chunk in memory", async () => {
    const t = localTransport();
    const bytes = randomBytes(READ_CHUNK_BYTES * 6 + 5);
    await fs.writeFile(path.join(remote, "big.bin"), bytes);
    const target = path.join(host, "big.bin");
    const read = t.readRange;
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const completed: number[] = [];
    t.readRange = async (remotePath, offset, length) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (offset === 0) await firstHeld;
        const chunk = await read(remotePath, offset, length);
        completed.push(offset);
        if (completed.length === 6) releaseFirst(); // every later chunk finished first
        return chunk;
      } finally {
        inFlight -= 1;
      }
    };
    await syncOut(t, { ...base, operations: [{ operationId: "f", files: [
      { sourcePath: path.join(remote, "big.bin"), targetPath: target, kind: "file" },
    ] }] }, remote);
    expect(completed[completed.length - 1]).toBe(0);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect((await fs.readFile(target)).equals(bytes)).toBe(true);
  });

  it("fails on a digest mismatch and promotes no file of the operation", async () => {
    const t = localTransport();
    await fs.writeFile(path.join(remote, "a"), "aaaa");
    await fs.writeFile(path.join(remote, "b"), "bbbb");
    const read = t.readRange;
    t.readRange = async (remotePath, offset, length) => {
      const bytes = Buffer.from(await read(remotePath, offset, length));
      if (remotePath.endsWith("/f1")) bytes[0] ^= 1;
      return bytes;
    };
    await expect(syncOut(t, { ...base, operations: [{ operationId: "two", files: [
      { sourcePath: path.join(remote, "a"), targetPath: path.join(host, "a"), kind: "file" },
      { sourcePath: path.join(remote, "b"), targetPath: path.join(host, "b"), kind: "file" },
    ] }] }, remote)).rejects.toThrow("digest mismatch");
    expect(await fs.readdir(host)).toEqual([]);
  });

  it("round-trips a directory: contents, a 0600 file, a symlink, nesting, default and custom excludes", async () => {
    const t = localTransport();
    const source = path.join(remote, "project");
    await makeTree(source);
    await fs.writeFile(path.join(source, ".paperclip-upload-leftover"), "scratch");
    const target = path.join(host, "restored");
    const result = await syncOut(t, { ...base, operations: [{ operationId: "dir", files: [
      { sourcePath: source, targetPath: target, kind: "directory", exclude: ["node_modules"] },
    ] }] }, remote);
    expect((await fs.readdir(target)).sort()).toEqual(["keep.txt", "link", "nested", "secret"]);
    expect(await mode(path.join(target, "secret"))).toBe(0o600);
    expect(await fs.readlink(path.join(target, "link"))).toBe("keep.txt");
    expect((await fs.readFile(path.join(target, "nested", "deep", "bin.dat"))).equals(Buffer.from([0, 255, 10, 13, 128]))).toBe(true);
    expect(result.operations[0].filesTransferred).toBe(4);
    expect(result.operations[0].bytesTransferred).toBeGreaterThan(0);
    expect(await scratchLeft(t)).toEqual([]);
  });

  it("exports an empty directory", async () => {
    const t = localTransport();
    await fs.mkdir(path.join(remote, "empty"));
    await syncOut(t, { ...base, operations: [{ operationId: "dir", files: [
      { sourcePath: path.join(remote, "empty"), targetPath: path.join(host, "b"), kind: "directory" },
    ] }] }, remote);
    expect(await fs.readdir(path.join(host, "b"))).toEqual([]);
  });

  it("refuses followSymlinks on an export before running anything in the box", async () => {
    const t = localTransport();
    const source = path.join(remote, "project");
    await makeTree(source);
    await fs.symlink(path.join(temp, "outside-secret"), path.join(source, "leak"));
    for (const kind of ["directory", "file"] as const) {
      await expect(syncOut(t, { ...base, operations: [{ operationId: "deref", files: [
        { sourcePath: kind === "file" ? path.join(source, "keep.txt") : source, targetPath: path.join(host, "a"), kind, followSymlinks: true },
      ] }] }, remote)).rejects.toThrow("does not follow symlinks");
    }
    expect(t.scripts).toEqual([]);
    expect(await fs.readdir(host)).toEqual([]);
  });

  it("exports from a prepared child workspace pinned to the root's real path plus the child's relative path", async () => {
    const t = localTransport();
    const child = path.join(remote, ".paperclip-workspaces", "ws-1");
    await fs.mkdir(child, { recursive: true });
    await fs.writeFile(path.join(child, "notes.txt"), "managed");
    const pinned = path.join(await fs.realpath(remote), ".paperclip-workspaces", "ws-1");
    await syncOut(t, { ...base, operations: [{ operationId: "f", files: [
      { sourcePath: path.join(child, "notes.txt"), targetPath: path.join(host, "notes.txt"), kind: "file" },
    ] }] }, child, { rootRealpaths: [pinned] });
    expect(await fs.readFile(path.join(host, "notes.txt"), "utf8")).toBe("managed");
  });

  describe("binds the confinement check and the read to the same object", () => {
    // A realpath shim answers truthfully, then swaps the path it was asked
    // about, so the swap lands exactly between the export's check and its read.
    async function racingTransport(trigger: string, swap: string) {
      const shimDir = path.join(temp, "shim");
      await fs.mkdir(shimDir);
      const real = execFileSync("sh", ["-c", "command -v realpath"]).toString().trim();
      const mark = path.join(temp, "swapped");
      await fs.writeFile(path.join(shimDir, "realpath"), [
        "#!/bin/sh",
        `out=$(${real} "$@") || exit $?`,
        `for a; do [ "$a" = ${JSON.stringify(trigger)} ] && [ ! -e ${JSON.stringify(mark)} ] && touch ${JSON.stringify(mark)} && sh -c ${JSON.stringify(swap)}; done`,
        'printf "%s\\n" "$out"',
      ].join("\n"), { mode: 0o755 });
      const t = localTransport();
      const exec = t.exec;
      t.exec = (script, opts) => exec(`PATH=${shimDir}:$PATH\n${script}`, opts);
      return { t, swapped: () => fs.access(mark).then(() => true, () => false) };
    }

    it("for a directory swapped for a link after it was checked", async () => {
      const source = path.join(remote, "project");
      await makeTree(source);
      const outside = path.join(temp, "outside-dir");
      await fs.mkdir(outside);
      await fs.writeFile(path.join(outside, "secret.txt"), "not the workspace");
      const { t, swapped } = await racingTransport(source, `mv ${source} ${source}-moved && ln -s ${outside} ${source}`);
      await expect(syncOut(t, { ...base, operations: [{ operationId: "dir", files: [
        { sourcePath: source, targetPath: path.join(host, "a"), kind: "directory" },
      ] }] }, remote)).rejects.toThrow(/escapes/);
      expect(await swapped()).toBe(true);
      expect(await fs.readdir(host)).toEqual([]);
    });

    it("for a file whose parent directory was swapped for a link after it was checked", async () => {
      const sub = path.join(remote, "sub");
      await fs.mkdir(sub);
      await fs.writeFile(path.join(sub, "notes.txt"), "workspace");
      const outside = path.join(temp, "outside-sub");
      await fs.mkdir(outside);
      await fs.writeFile(path.join(outside, "notes.txt"), "not the workspace");
      const source = path.join(sub, "notes.txt");
      const { t, swapped } = await racingTransport(source, `mv ${sub} ${sub}-moved && ln -s ${outside} ${sub}`);
      await expect(syncOut(t, { ...base, operations: [{ operationId: "f", files: [
        { sourcePath: source, targetPath: path.join(host, "notes.txt"), kind: "file" },
      ] }] }, remote)).rejects.toThrow(/escapes/);
      expect(await swapped()).toBe(true);
      expect(await fs.readdir(host)).toEqual([]);
    });
  });

  it("refuses an export when the workspace root resolves somewhere other than where the lease pinned it", async () => {
    const t = localTransport();
    await fs.writeFile(path.join(remote, "notes.txt"), "workspace");
    const pinned = await fs.realpath(remote);
    const op = { ...base, operations: [{ operationId: "f", files: [
      { sourcePath: path.join(remote, "notes.txt"), targetPath: path.join(host, "notes.txt"), kind: "file" as const },
    ] }] };
    await syncOut(t, op, remote, { rootRealpaths: [pinned] });
    expect(await fs.readFile(path.join(host, "notes.txt"), "utf8")).toBe("workspace");
    await fs.rm(path.join(host, "notes.txt"));
    // The workspace path is swapped for a link to another directory, so both
    // the root and the source would now resolve into the replacement.
    const elsewhere = path.join(temp, "elsewhere");
    await fs.mkdir(elsewhere);
    await fs.writeFile(path.join(elsewhere, "notes.txt"), "not the workspace");
    await fs.rename(remote, `${remote}-moved`);
    await fs.symlink(elsewhere, remote);
    await expect(syncOut(t, op, remote, { rootRealpaths: [pinned] })).rejects.toThrow(/root changed/);
    expect(await fs.readdir(host)).toEqual([]);
  });

  it("rejects a source whose in-box realpath escapes the root before reading any byte", async () => {
    const t = localTransport();
    const outside = path.join(temp, "outside-secret");
    await fs.writeFile(outside, "host secret");
    await fs.symlink(outside, path.join(remote, "link"));
    await expect(syncOut(t, { ...base, operations: [{ operationId: "esc", files: [
      { sourcePath: path.join(remote, "link"), targetPath: path.join(host, "link"), kind: "file" },
    ] }] }, remote)).rejects.toThrow(/exit 42/);
    expect(t.reads).toEqual([]);
    expect(await fs.readdir(host)).toEqual([]);
  });

  it("refuses a directory whose export carries an escaping symlink, with no retry and nothing written", async () => {
    // As on Daytona: no rebuild from the live tree, which would reopen nested
    // paths after the check.
    const t = localTransport();
    const source = path.join(remote, "project");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "safe"), "content");
    await fs.symlink("../../outside", path.join(source, "escape"));
    await fs.symlink("/etc/passwd", path.join(source, "absolute"));
    const target = path.join(host, "restored");
    await expect(syncOut(t, { ...base, operations: [{ operationId: "dir", files: [
      { sourcePath: source, targetPath: target, kind: "directory" },
    ] }] }, remote)).rejects.toThrow(/link/);
    await expect(fs.stat(target)).rejects.toThrow();
    expect(t.scripts.filter((script) => script.includes("tar -c"))).toHaveLength(1);
    expect(await scratchLeft(t)).toEqual([]);
  });

  it("uses literal anchored excludes and keeps ._* names when preserving source entries", async () => {
    const t = localTransport({ exec: async (script) => { t.scripts.push(script); return { exitCode: 1, stdout: "", stderr: "stop" }; } });
    await expect(syncOut(t, { ...base, operations: [{ operationId: "p", files: [
      { sourcePath: path.join(remote, "out"), targetPath: path.join(host, "out"), kind: "directory", preserveSourceEntries: true, exclude: ["a/*.txt"] },
    ] }] }, remote)).rejects.toThrow("stop");
    const script = t.scripts[0];
    expect(script).toContain("--anchored --no-wildcards");
    expect(script).toContain("--exclude 'a/*.txt' --exclude './a/*.txt'");
    expect(script).not.toContain("'._*'");
  });

  it("enforces the output byte bound before pulling", async () => {
    const t = localTransport();
    await fs.writeFile(path.join(remote, "f"), randomBytes(1024));
    await expect(syncOut(t, { ...base, operations: [{ operationId: "f", files: [
      { sourcePath: path.join(remote, "f"), targetPath: path.join(host, "f"), kind: "file" },
    ] }] }, remote, { maxOutputBytes: 100 })).rejects.toThrow(/exceeds the 100-byte limit/);
    expect(t.reads).toEqual([]);
  });

  it("refuses post-upload commands", async () => {
    const t = localTransport();
    await expect(syncOut(t, { ...base, operations: [{ operationId: "x", files: [], postUploadCommands: [{ command: "true" }] }] }, remote))
      .rejects.toThrow("does not run post-upload commands");
    expect(t.scripts).toEqual([]);
  });
});

describe("confinement and archive validation", () => {
  it.each(["/etc/passwd", "relative/path", "/WS/../secret", "/WS-other/file"])("rejects unconfined sandbox path %s before any box call", async (raw) => {
    const sandboxPath = raw.replace("/WS", remote);
    const t = localTransport();
    await expect(syncOut(t, { ...base, operations: [{ operationId: "bad", files: [
      { sourcePath: sandboxPath, targetPath: path.join(host, "f"), kind: "file" },
    ] }] }, remote)).rejects.toThrow();
    await fs.writeFile(path.join(host, "src"), "x");
    await expect(syncIn(t, { ...base, operations: [{ operationId: "bad", files: [
      { sourcePath: path.join(host, "src"), targetPath: sandboxPath, kind: "file" },
    ] }] }, remote)).rejects.toThrow();
    expect(t.scripts).toEqual([]);
    expect(t.uploads).toEqual([]);
  });

  it("accepts sandbox paths under extra roots and rejects a post-upload cwd outside them", async () => {
    const t = localTransport();
    const assets = path.join(temp, "box", "assets");
    const source = path.join(host, "f");
    await fs.writeFile(source, "x");
    await syncIn(t, { ...base, operations: [{ operationId: "a", files: [{ sourcePath: source, targetPath: path.join(assets, "f"), kind: "file" }] }] }, remote, { roots: [remote, assets] });
    expect(await fs.readFile(path.join(assets, "f"), "utf8")).toBe("x");
    await expect(syncIn(t, { ...base, operations: [{ operationId: "b", files: [], postUploadCommands: [{ command: "true", cwd: "/etc" }] }] }, remote))
      .rejects.toThrow(/escapes/);
  });

  it("rejects invalid modes and kinds before any box call", async () => {
    const t = localTransport();
    await expect(syncIn(t, { ...base, operations: [{ operationId: "m", files: [
      { sourcePath: path.join(host, "f"), targetPath: path.join(remote, "f"), kind: "file", mode: 0o10000 },
    ] }] }, remote)).rejects.toThrow(/mode/);
    await expect(syncIn(t, { ...base, operations: [{ operationId: "k", files: [
      { sourcePath: path.join(host, "f"), targetPath: path.join(remote, "f"), kind: "socket" as never },
    ] }] }, remote)).rejects.toThrow(/kind/);
    expect(t.scripts).toEqual([]);
  });

  // Minimal ustar writer so the test controls member names, types and links.
  function rawTar(entries: Array<{ name: string; type?: string; link?: string; body?: string }>): Buffer {
    const blocks: Buffer[] = [];
    for (const entry of entries) {
      const body = Buffer.from(entry.body ?? "");
      const header = Buffer.alloc(512);
      header.write(entry.name, 0, 100);
      header.write("0000644\0", 100);
      header.write("0000000\0", 108);
      header.write("0000000\0", 116);
      header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
      header.write("00000000000\0", 136);
      header.write("        ", 148);
      header.write(entry.type ?? "0", 156);
      if (entry.link) header.write(entry.link, 157, 100);
      header.write("ustar\0", 257);
      header.write("00", 263);
      let sum = 0;
      for (const byte of header) sum += byte;
      header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
      blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
    }
    blocks.push(Buffer.alloc(1024));
    return Buffer.concat(blocks);
  }

  it.each([
    ["a traversal member", [{ name: "../evil", body: "x" }]],
    ["an absolute member", [{ name: "/etc/evil", body: "x" }]],
    ["an escaping symlink", [{ name: "link", type: "2", link: "../../outside" }]],
    ["an absolute symlink", [{ name: "link", type: "2", link: "/etc/passwd" }]],
    ["an escaping hardlink", [{ name: "hard", type: "1", link: "../outside" }]],
    ["a fifo", [{ name: "pipe", type: "6" }]],
  ])("refuses an archive with %s", async (_label, entries) => {
    const file = path.join(temp, "bad.tar");
    await fs.writeFile(file, rawTar(entries));
    await expect(assertArchiveSafe(file)).rejects.toThrow();
  });

  it("accepts in-tree files, directories and relative links", async () => {
    const file = path.join(temp, "good.tar");
    await fs.writeFile(file, rawTar([
      { name: "dir/", type: "5" },
      { name: "dir/file", body: "x" },
      { name: "dir/link", type: "2", link: "file" },
      { name: "up", type: "2", link: "dir/file" },
      { name: "hard", type: "1", link: "dir/file" },
    ]));
    await expect(assertArchiveSafe(file)).resolves.toBeUndefined();
  });
});
