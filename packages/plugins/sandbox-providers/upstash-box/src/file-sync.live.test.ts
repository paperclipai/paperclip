import path from "node:path";
import os from "node:os";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { Box } from "@upstash/box";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { syncIn, syncOut, type SyncTransport } from "./file-sync.js";

// UPSTASH_BOX_LIVE_TEST=1 runs these against real boxes (UPSTASH_BOX_API_KEY).
// UPSTASH_BOX_LIVE_BENCH_MIB=1,20,80 also times single-file round trips.
const live = process.env.UPSTASH_BOX_LIVE_TEST === "1";
const benchSizes = (process.env.UPSTASH_BOX_LIVE_BENCH_MIB ?? "").split(",").filter(Boolean).map(Number);
const REMOTE = "/workspace/home/paperclip";
const base = { driverKey: "upstash-box", companyId: "c", environmentId: "e", config: {}, lease: { providerLeaseId: "live" } };

function boxTransport(box: Box): SyncTransport {
  return {
    async exec(script, opts) {
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      const session = await box.exec.session({
        argv: ["bash", "-c", script],
        onStdout: (bytes) => out.push(Buffer.from(bytes)),
        onStderr: (bytes) => err.push(Buffer.from(bytes)),
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const exitCode = await Promise.race([
        session.wait(),
        new Promise<number>((resolve) => {
          timer = setTimeout(() => { session.kill("KILL"); resolve(124); }, opts?.timeoutMs ?? 600_000);
        }),
      ]).finally(() => clearTimeout(timer));
      return { exitCode, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") };
    },
    async upload(files) {
      await box.files.upload(files.map((file) => ({ path: file.localPath, destination: file.remotePath })));
    },
    async readRange(remotePath, offset, length) {
      return Buffer.from(await box.files.read(remotePath, { encoding: "base64", offset, length }), "base64");
    },
  };
}

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

describe.skipIf(!live)("Upstash Box native file sync (live)", () => {
  let box: Box;
  let t: SyncTransport;
  let host: string;
  const timings: Record<string, number> = {};
  const timed = async <T>(label: string, work: () => Promise<T>): Promise<T> => {
    const startedAt = performance.now();
    try { return await work(); } finally { timings[label] = Math.round(performance.now() - startedAt); }
  };
  const sh = async (script: string) => {
    const result = await t.exec(script);
    if (result.exitCode !== 0) throw new Error(`box command failed (${result.exitCode}): ${result.stderr}`);
    return result.stdout;
  };

  beforeAll(async () => {
    host = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "upstash-sync-live-")));
    box = await Box.create({ name: `paperclip-filesync-live-${randomUUID().slice(0, 8)}` });
    t = boxTransport(box);
    await sh(`mkdir -p ${REMOTE}`);
  }, 180_000);

  afterAll(async () => {
    try {
      await box?.delete();
    } finally {
      await fs.rm(host, { recursive: true, force: true });
      console.log("Upstash Box file sync live timings (ms):", JSON.stringify(timings));
    }
  }, 120_000);

  it("round-trips files, a 0600 file, a symlink, a nested dir, excludes, a 20 MiB binary and followSymlinks", async () => {
    const src = path.join(host, "src");
    await fs.mkdir(path.join(src, "nested", "deep"), { recursive: true });
    await fs.mkdir(path.join(src, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(src, "keep.txt"), "hello");
    await fs.writeFile(path.join(src, "secret"), "s3cr3t", { mode: 0o600 });
    await fs.chmod(path.join(src, "secret"), 0o600);
    await fs.writeFile(path.join(src, "nested", "deep", "note.md"), "# deep");
    await fs.writeFile(path.join(src, "node_modules", "skip"), "skip");
    await fs.writeFile(path.join(src, "._double"), "skip");
    await fs.symlink("keep.txt", path.join(src, "link"));
    const big = randomBytes(20 * 1024 * 1024);
    await fs.writeFile(path.join(src, "big.bin"), big);
    const token = path.join(host, "token");
    await fs.writeFile(token, "tok");

    const inbound = await timed("syncIn.tree+20MiB", () => syncIn(t, { ...base, operations: [{ operationId: "in", files: [
      { sourcePath: src, targetPath: `${REMOTE}/project`, kind: "directory", exclude: ["node_modules"] },
      { sourcePath: src, targetPath: `${REMOTE}/deref`, kind: "directory", followSymlinks: true },
      { sourcePath: token, targetPath: `${REMOTE}/auth/token`, kind: "file", mode: 0o600 },
    ], postUploadCommands: [{ command: "ls -A project | sort | tr '\\n' ' ' > listing", cwd: REMOTE }] }] }, REMOTE));
    // project: 5 (node_modules and ._double left out); deref: 6 (node_modules kept); token: 1.
    expect(inbound.operations[0].filesTransferred).toBe(5 + 6 + 1);

    const report = await sh([
      `cd ${REMOTE}`,
      "cat listing; echo",
      "stat -c '%a' project/secret auth/token",
      "readlink project/link; [ -L deref/link ] && echo deref-link || cat deref/link; echo",
      "sha256sum < project/big.bin | cut -c1-64",
      "cat project/nested/deep/note.md; echo",
      "ls -A /tmp | grep -c '^.paperclip-upload' || true",
    ].join("\n"));
    expect(report.split("\n")).toEqual([
      "big.bin keep.txt link nested secret ",
      "600", "600",
      "keep.txt", "hello",
      sha(big),
      "# deep",
      "0",
      "",
    ]);

    // Escaping links planted in the box fail the export, and nothing is written.
    await sh(`cd ${REMOTE}/project && ln -s /etc/passwd abs && ln -s ../../../../etc evil && touch ._kept_out`);
    const restored = path.join(host, "restored");
    const outboundOp = { ...base, operations: [{ operationId: "out", files: [
      { sourcePath: `${REMOTE}/project`, targetPath: restored, kind: "directory" as const },
      { sourcePath: `${REMOTE}/auth/token`, targetPath: path.join(host, "token-back"), kind: "file" as const, mode: 0o600 },
    ] }] };
    await expect(syncOut(t, outboundOp, REMOTE)).rejects.toThrow(/link/);
    await expect(fs.stat(restored)).rejects.toThrow();
    await sh(`cd ${REMOTE}/project && rm abs evil`);
    const outbound = await timed("syncOut.tree+20MiB", () => syncOut(t, outboundOp, REMOTE));
    expect(outbound.operations[0].filesTransferred).toBe(5 + 1);
    expect((await fs.readdir(restored)).sort()).toEqual(["big.bin", "keep.txt", "link", "nested", "secret"]);
    expect(sha(await fs.readFile(path.join(restored, "big.bin")))).toBe(sha(big));
    expect((await fs.stat(path.join(restored, "secret"))).mode & 0o777).toBe(0o600);
    expect(await fs.readlink(path.join(restored, "link"))).toBe("keep.txt");
    expect(await fs.readFile(path.join(restored, "nested", "deep", "note.md"), "utf8")).toBe("# deep");
    expect(await fs.readFile(path.join(host, "token-back"), "utf8")).toBe("tok");
    expect((await fs.stat(path.join(host, "token-back"))).mode & 0o777).toBe(0o600);
    expect((await sh("ls -A /tmp | grep -c '^.paperclip-upload' || true")).trim()).toBe("0");
  }, 900_000);

  it("refuses an outbound source that is a symlink out of the workspace", async () => {
    await sh(`ln -sfn /etc/hostname ${REMOTE}/hostname-link`);
    await expect(syncOut(t, { ...base, operations: [{ operationId: "esc", files: [
      { sourcePath: `${REMOTE}/hostname-link`, targetPath: path.join(host, "leak"), kind: "file" },
    ] }] }, REMOTE)).rejects.toThrow(/exit 42/);
    await expect(fs.stat(path.join(host, "leak"))).rejects.toThrow();
  }, 120_000);

  it("refuses followSymlinks on an export, and an export whose workspace root was swapped for a link", async () => {
    await sh(`mkdir -p ${REMOTE}/deref && echo ok > ${REMOTE}/deref/keep.txt && ln -sfn /etc/hostname ${REMOTE}/deref/leak`);
    await expect(syncOut(t, { ...base, operations: [{ operationId: "deref", files: [
      { sourcePath: `${REMOTE}/deref`, targetPath: path.join(host, "deref"), kind: "directory", followSymlinks: true },
    ] }] }, REMOTE)).rejects.toThrow("does not follow symlinks");
    await expect(fs.stat(path.join(host, "deref"))).rejects.toThrow();

    // A root pinned to where the workspace resolved, then swapped for a link.
    const swapRoot = `${REMOTE}/swap-root`;
    const pinned = (await sh(`mkdir -p ${swapRoot} && echo workspace > ${swapRoot}/notes.txt && realpath ${swapRoot}`)).trim();
    const op = { ...base, operations: [{ operationId: "swap", files: [
      { sourcePath: `${swapRoot}/notes.txt`, targetPath: path.join(host, "notes.txt"), kind: "file" as const },
    ] }] };
    await syncOut(t, op, swapRoot, { rootRealpaths: [pinned] });
    expect(await fs.readFile(path.join(host, "notes.txt"), "utf8")).toBe("workspace\n");
    await fs.rm(path.join(host, "notes.txt"));
    await sh(`mkdir -p /tmp/elsewhere && echo other > /tmp/elsewhere/notes.txt && mv ${swapRoot} ${swapRoot}-moved && ln -s /tmp/elsewhere ${swapRoot}`);
    await expect(syncOut(t, op, swapRoot, { rootRealpaths: [pinned] })).rejects.toThrow(/root changed/);
    await expect(fs.stat(path.join(host, "notes.txt"))).rejects.toThrow();
  }, 180_000);

  it("exports from a prepared child workspace and refuses a parent swapped mid-export", async () => {
    // Paperclip's managed workspaces live in <root>/.paperclip-workspaces/<id>.
    const child = `${REMOTE}/.paperclip-workspaces/ws-live`;
    const pinned = (await sh(`mkdir -p ${child}/sub && echo managed > ${child}/sub/notes.txt && realpath ${child}`)).trim();
    const op = { ...base, operations: [{ operationId: "child", files: [
      { sourcePath: `${child}/sub/notes.txt`, targetPath: path.join(host, "child-notes.txt"), kind: "file" as const },
    ] }] };
    await syncOut(t, op, child, { rootRealpaths: [pinned] });
    expect(await fs.readFile(path.join(host, "child-notes.txt"), "utf8")).toBe("managed\n");
    await fs.rm(path.join(host, "child-notes.txt"));

    // A realpath shim that swaps sub/ for a link right after the export checked
    // the source, so the swap lands between the check and the read.
    await sh(`mkdir -p /tmp/pc-shim /tmp/pc-outside && echo secret > /tmp/pc-outside/notes.txt && rm -f /tmp/pc-swapped && cat > /tmp/pc-shim/realpath <<'X'
#!/bin/sh
out=$(/usr/bin/realpath "$@") || exit $?
for a; do [ "$a" = "${child}/sub/notes.txt" ] && [ ! -e /tmp/pc-swapped ] && touch /tmp/pc-swapped && mv ${child}/sub ${child}/sub-moved && ln -s /tmp/pc-outside ${child}/sub; done
printf "%s\\n" "$out"
X
chmod +x /tmp/pc-shim/realpath`);
    const racing: SyncTransport = { ...t, exec: (script, opts) => t.exec(`PATH=/tmp/pc-shim:$PATH\n${script}`, opts) };
    await expect(syncOut(racing, op, child, { rootRealpaths: [pinned] })).rejects.toThrow(/escapes/);
    expect((await sh("ls /tmp/pc-swapped")).trim()).toBe("/tmp/pc-swapped");
    await expect(fs.stat(path.join(host, "child-notes.txt"))).rejects.toThrow();
  }, 180_000);

  it.each(benchSizes)("times a %i MiB single-file round trip", async (mib) => {
    const file = path.join(host, `bench-${mib}`);
    const bytes = randomBytes(mib * 1024 * 1024);
    await fs.writeFile(file, bytes);
    await timed(`bench.in.${mib}MiB`, () => syncIn(t, { ...base, operations: [{ operationId: "b", files: [
      { sourcePath: file, targetPath: `${REMOTE}/bench.bin`, kind: "file" },
    ] }] }, REMOTE));
    await timed(`bench.out.${mib}MiB`, () => syncOut(t, { ...base, operations: [{ operationId: "b", files: [
      { sourcePath: `${REMOTE}/bench.bin`, targetPath: `${file}.back`, kind: "file" },
    ] }] }, REMOTE));
    expect(sha(await fs.readFile(`${file}.back`))).toBe(sha(bytes));
  }, 1_800_000);
});
