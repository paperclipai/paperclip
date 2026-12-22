import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAzureFoundryDriverConfig } from "./config.js";
import {
  MAX_SYNC_ARCHIVE_BYTES,
  MAX_SYNC_EXTRACT_BYTES,
  assertConfinedHostPath,
  assertConfinedSandboxPath,
  performFoundrySyncIn,
  performFoundrySyncOut,
  validateHostTarArchive,
} from "./file-sync.js";
import { createFoundryClient } from "./foundry-client.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * Crafts a valid USTAR 512-byte header + padded data blocks directly in memory
 * so tests can produce malicious `..` paths, hardlinks, FIFOs, and ` -> ` names
 * that host `tar -c` might sanitize or refuse to create.
 */
function buildRawTarGz(
  entries: Array<{
    name: string;
    typeFlag: string;
    linkname?: string;
    mode?: number;
    content?: Buffer;
  }>,
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const hdr = Buffer.alloc(512, 0);
    const content = entry.content ?? Buffer.alloc(0);
    hdr.write(entry.name, 0, Math.min(Buffer.byteLength(entry.name), 100), "utf8");
    hdr.write(((entry.mode ?? 0o644) & 0o7777).toString(8).padStart(7, "0") + "\0", 100, 8, "ascii");
    hdr.write("0000000\0", 108, 8, "ascii");
    hdr.write("0000000\0", 116, 8, "ascii");
    hdr.write(content.byteLength.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    hdr.write("00000000000\0", 136, 12, "ascii");
    hdr.fill(0x20, 148, 156);
    hdr[156] = entry.typeFlag.charCodeAt(0);
    if (entry.linkname) {
      hdr.write(entry.linkname, 157, Math.min(Buffer.byteLength(entry.linkname), 100), "utf8");
    }
    hdr.write("ustar\0", 257, 6, "ascii");
    hdr.write("00", 263, 2, "ascii");

    let sum = 0;
    for (let i = 0; i < 512; i += 1) {
      sum += hdr[i]!;
    }
    hdr.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    blocks.push(hdr);

    if (content.byteLength > 0) {
      const padded = Buffer.alloc(Math.ceil(content.byteLength / 512) * 512, 0);
      content.copy(padded);
      blocks.push(padded);
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("@paperclipai/plugin-azure-foundry file-sync & O(1) disk tar validation", () => {
  it("matches the Go launcher's 32 MiB compressed / 256 MiB decompressed sync size contract", () => {
    expect(MAX_SYNC_ARCHIVE_BYTES).toBe(32 * 1024 * 1024);
    expect(MAX_SYNC_EXTRACT_BYTES).toBe(256 * 1024 * 1024);
  });

  it("binary-parses tar headers portably across Linux/macOS and rejects delimiter spoofing, traversals, hardlinks, FIFOs, and chained symlinks", async () => {
    expect(() =>
      assertConfinedSandboxPath("/home/session", "/home/session/workspaces/a.txt", "target"),
    ).not.toThrow();
    expect(() =>
      assertConfinedSandboxPath("/home/session", "/etc/passwd", "target"),
    ).toThrow(/escapes sandbox root/);
    expect(() =>
      assertConfinedSandboxPath("/home/session", "/home/session/../../etc/shadow", "target"),
    ).toThrow(/escapes sandbox root/);

    const tmp = await makeTempDir("foundry-tar-guard-");
    const srcDir = path.join(tmp, "src");
    const destDir = path.join(tmp, "dest");
    await fs.mkdir(srcDir, { recursive: true });
    await fs.mkdir(destDir, { recursive: true });

    await fs.symlink("/etc/passwd", path.join(srcDir, "evil-link"));
    const evilArchive = path.join(tmp, "evil.tar.gz");
    execFileSync("tar", ["-czf", evilArchive, "-C", srcDir, "evil-link"]);
    await expect(validateHostTarArchive(evilArchive, destDir)).rejects.toThrow(
      /forbidden absolute target|escapes destination/,
    );

    const delimiterSpoofArchive = path.join(tmp, "spoof.tar.gz");
    await fs.writeFile(
      delimiterSpoofArchive,
      buildRawTarGz([
        {
          name: "x y link -> safe",
          typeFlag: "2",
          linkname: "/etc/passwd",
        },
      ]),
    );
    await expect(validateHostTarArchive(delimiterSpoofArchive, destDir)).rejects.toThrow(
      /forbidden absolute target/,
    );

    const traversalArchive = path.join(tmp, "traversal.tar.gz");
    await fs.writeFile(
      traversalArchive,
      buildRawTarGz([
        {
          name: "sub/../../outside.txt",
          typeFlag: "0",
          content: Buffer.from("pwn"),
        },
      ]),
    );
    await expect(validateHostTarArchive(traversalArchive, destDir)).rejects.toThrow(
      /escapes destination/,
    );

    const hardlinkArchive = path.join(tmp, "hardlink.tar.gz");
    await fs.writeFile(
      hardlinkArchive,
      buildRawTarGz([{ name: "hl", typeFlag: "1", linkname: "target" }]),
    );
    await expect(validateHostTarArchive(hardlinkArchive, destDir)).rejects.toThrow(
      /Refusing unsafe tar member type \(1\)/,
    );

    const fifoArchive = path.join(tmp, "fifo.tar.gz");
    await fs.writeFile(
      fifoArchive,
      buildRawTarGz([{ name: "pipe", typeFlag: "6" }]),
    );
    await expect(validateHostTarArchive(fifoArchive, destDir)).rejects.toThrow(
      /Refusing unsafe tar member type \(6\)/,
    );

    const gnuSparseTypeArchive = path.join(tmp, "gnu-sparse-type.tar.gz");
    await fs.writeFile(
      gnuSparseTypeArchive,
      buildRawTarGz([{ name: "sparse.bin", typeFlag: "S", content: Buffer.from("data") }]),
    );
    await expect(validateHostTarArchive(gnuSparseTypeArchive, destDir)).rejects.toThrow(
      /GNU sparse tar entries are not permitted/,
    );

    const paxSparseField = "24 GNU.sparse.size=9999999\n";
    const gnuSparsePaxArchive = path.join(tmp, "gnu-sparse-pax.tar.gz");
    await fs.writeFile(
      gnuSparsePaxArchive,
      buildRawTarGz([
        {
          name: "PaxHeader/sparse.bin",
          typeFlag: "x",
          content: Buffer.from(`${Buffer.byteLength(" GNU.sparse.size=9999999\n") + 2} GNU.sparse.size=9999999\n`),
        },
        { name: "sparse.bin", typeFlag: "0", content: Buffer.from("x") },
      ]),
    );
    await expect(validateHostTarArchive(gnuSparsePaxArchive, destDir)).rejects.toThrow(
      /GNU sparse PAX tar archives are not permitted/,
    );
    void paxSparseField;

    const chainedArchive = path.join(tmp, "chained.tar.gz");
    await fs.writeFile(
      chainedArchive,
      buildRawTarGz([
        { name: "up", typeFlag: "2", linkname: "." },
        { name: "sub/", typeFlag: "5" },
        { name: "sub/hop", typeFlag: "2", linkname: "../escape" },
        { name: "escape", typeFlag: "2", linkname: ".." },
        { name: "sub/hop2", typeFlag: "2", linkname: "../escape/outside" },
      ]),
    );
    await expect(validateHostTarArchive(chainedArchive, destDir)).rejects.toThrow(
      /escapes destination/,
    );

    const validSrc = path.join(tmp, "valid-src");
    await fs.mkdir(path.join(validSrc, "releases", "v1"), { recursive: true });
    await fs.writeFile(path.join(validSrc, "releases", "v1", "index.js"), "console.log('ok');\n");
    await fs.symlink("releases/v1", path.join(validSrc, "current"));
    const validArchive = path.join(tmp, "valid.tar.gz");
    execFileSync("tar", ["-czf", validArchive, "-C", validSrc, "releases", "current"]);
    await expect(validateHostTarArchive(validArchive, destDir)).resolves.toBeUndefined();
  });

  it("excludes .paperclip-published from uploaded tarballs, handles digest probe cache miss -> full upload, and runs postUploadCommands after multi-file digest hits", async () => {
    const tmp = await makeTempDir("foundry-skill-skip-");
    const skillDir = path.join(tmp, "skill");
    await fs.mkdir(skillDir, { recursive: true });
    const digest = "b".repeat(64);
    await fs.writeFile(path.join(skillDir, ".paperclip-published"), `${digest}\n`);
    await fs.writeFile(path.join(skillDir, "SKILL.md"), "# Skill\n");
    const extraFile = path.join(tmp, "extra.txt");
    await fs.writeFile(extraFile, "extra-config\n");

    let remoteCached = false;
    const invokedOps: Array<{ op: string; payload: Record<string, unknown>; restore?: unknown }> = [];
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        op?: string;
        payload?: Record<string, unknown>;
        restore?: unknown;
      };
      const op = parsed.op ?? "";
      const payload = parsed.payload ?? {};
      invokedOps.push({ op, payload, restore: parsed.restore });

      if (op === "exec") {
        return new Response(
          JSON.stringify({
            ok: true,
            op: "exec",
            result: { exitCode: 0, timedOut: false, stdout: "", stderr: "" },
          }),
          { status: 200 },
        );
      }

      if (payload.digestProbe && !remoteCached) {
        return new Response(
          JSON.stringify({
            ok: true,
            op: "sync_in",
            result: {
              targetPath: "/home/session/skills/test",
              skipped: false,
              cacheMiss: true,
              reason: "digest_miss",
              filesTransferred: 0,
              bytesTransferred: 0,
            },
          }),
          { status: 200 },
        );
      }

      if (!payload.digestProbe && typeof payload.contentBase64 === "string") {
        if (payload.kind === "directory") {
          remoteCached = true;
        }
        return new Response(
          JSON.stringify({
            ok: true,
            op: "sync_in",
            result: {
              targetPath: String(payload.targetPath ?? "/home/session/skills/test"),
              skipped: false,
              filesTransferred: 1,
              bytesTransferred: 128,
            },
          }),
          { status: 200 },
        );
      }

      return new Response(
        JSON.stringify({
          ok: true,
          op: "sync_in",
          result: {
            targetPath: "/home/session/skills/test",
            skipped: true,
            reason: "digest_match",
            filesTransferred: 0,
            bytesTransferred: 0,
          },
        }),
        { status: 200 },
      );
    });

    const client = createFoundryClient({
      config: parseAzureFoundryDriverConfig({
        projectEndpoint: "http://127.0.0.1:8088/api/projects/test",
        authMode: "launcher_token",
        launcherSecret: "sec-1",
        allowLoopbackHttpForTest: true,
      }),
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    const firstResult = await performFoundrySyncIn({
      client,
      sessionId: "pc-agent-1",
      sandboxRoot: "/home/session",
      operations: [
        {
          operationId: "op-skill-first",
          files: [
            {
              sourcePath: skillDir,
              targetPath: "/home/session/skills/test",
              kind: "directory",
            },
          ],
        },
      ],
    });
    expect(firstResult.operations[0]?.filesTransferred).toBe(1);
    expect(invokedOps).toHaveLength(2);
    expect(invokedOps.every((entry) => entry.restore === undefined)).toBe(true);
    expect(invokedOps[0]?.payload.digestProbe).toBe(true);
    expect(invokedOps[0]?.payload.contentBase64).toBeUndefined();
    const uploadedB64 = String(invokedOps[1]?.payload.contentBase64 ?? "");
    expect(uploadedB64.length).toBeGreaterThan(0);
    const inspectTarPath = path.join(tmp, "uploaded.tar.gz");
    await fs.writeFile(inspectTarPath, Buffer.from(uploadedB64, "base64"));
    const tarMembers = execFileSync("tar", ["-tzf", inspectTarPath], { encoding: "utf8" })
      .trim()
      .split("\n");
    expect(tarMembers).toContain("SKILL.md");
    expect(tarMembers).not.toContain(".paperclip-published");

    invokedOps.length = 0;
    const secondResult = await performFoundrySyncIn({
      client,
      sessionId: "pc-agent-1",
      sandboxRoot: "/home/session",
      operations: [
        {
          operationId: "op-skill-second",
          files: [
            {
              sourcePath: extraFile,
              targetPath: "/home/session/skills/test/extra.txt",
              kind: "file",
            },
            {
              sourcePath: skillDir,
              targetPath: "/home/session/skills/test",
              kind: "directory",
            },
          ],
          postUploadCommands: [{ command: "chmod +x /home/session/skills/test/run.sh" }],
        },
      ],
    });
    expect(secondResult.operations[0]).toEqual({
      operationId: "op-skill-second",
      filesTransferred: 1,
      bytesTransferred: 128,
    });
    expect(invokedOps.map((x) => x.op)).toEqual(["sync_in", "sync_in", "exec"]);
    expect(invokedOps[1]?.payload.digestProbe).toBe(true);
    expect(invokedOps[1]?.payload.postUploadCommands).toBeUndefined();
    expect(invokedOps[2]?.payload).toMatchObject({
      command: "/bin/sh",
      args: ["-c", "chmod +x /home/session/skills/test/run.sh"],
      cwd: "/home/session/skills/test",
    });
  });

  it("enforces real host destination confinement, rejects dangling leaf & ancestor symlinks and '..' paths, bounds HTTP responses, and writes sync_out atomically", async () => {
    const tmp = await makeTempDir("foundry-syncout-");
    const allowedRoot = path.join(tmp, "workspace");
    const outsideDir = path.join(tmp, "outside");
    await fs.mkdir(allowedRoot, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    await expect(
      assertConfinedHostPath(allowedRoot, path.join(outsideDir, "escape.txt"), "test"),
    ).rejects.toThrow(/escapes root/);

    const hostFile = path.join(allowedRoot, "out", "secret.txt");
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          op: "sync_out",
          result: {
            sourcePath: "/home/session/workspaces/secret.txt",
            kind: "file",
            contentBase64: Buffer.from("top-secret-bytes").toString("base64"),
            filesTransferred: 1,
            bytesTransferred: 16,
          },
        }),
        { status: 200 },
      ),
    );

    const client = createFoundryClient({
      config: parseAzureFoundryDriverConfig({
        projectEndpoint: "http://127.0.0.1:8088/api/projects/test",
        authMode: "launcher_token",
        launcherSecret: "sec-1",
        allowLoopbackHttpForTest: true,
      }),
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    await expect(
      performFoundrySyncOut({
        client,
        sessionId: "pc-agent-1",
        sandboxRoot: "/home/session",
        operations: [
          {
            operationId: "op-bad-dots",
            files: [
              {
                sourcePath: "/home/session/workspaces/secret.txt",
                targetPath: `${allowedRoot}/../outside/secret.txt`,
                kind: "file",
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow(/without "\.\."/);

    await expect(
      performFoundrySyncOut({
        client,
        sessionId: "pc-agent-1",
        sandboxRoot: "/home/session",
        allowedHostRoot: allowedRoot,
        operations: [
          {
            operationId: "op-bad-root",
            files: [
              {
                sourcePath: "/home/session/workspaces/secret.txt",
                targetPath: path.join(outsideDir, "secret.txt"),
                kind: "file",
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow(/escapes root/);

    const symlinkTarget = path.join(allowedRoot, "link-out.txt");
    await fs.symlink(path.join(outsideDir, "pwn.txt"), symlinkTarget);
    await expect(
      performFoundrySyncOut({
        client,
        sessionId: "pc-agent-1",
        sandboxRoot: "/home/session",
        allowedHostRoot: allowedRoot,
        operations: [
          {
            operationId: "op-bad-symlink-escape",
            files: [
              {
                sourcePath: "/home/session/workspaces/secret.txt",
                targetPath: symlinkTarget,
                kind: "file",
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow(/host symlink escapes root/);

    await expect(
      performFoundrySyncOut({
        client,
        sessionId: "pc-agent-1",
        sandboxRoot: "/home/session",
        operations: [
          {
            operationId: "op-bad-symlink-leaf",
            files: [
              {
                sourcePath: "/home/session/workspaces/secret.txt",
                targetPath: symlinkTarget,
                kind: "file",
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow(/cannot be a symbolic link/);

    const symlinkDir = path.join(allowedRoot, "symlink-dir");
    await fs.symlink(outsideDir, symlinkDir);
    const throughSymlinkDirTarget = path.join(symlinkDir, "out.txt");
    await expect(
      performFoundrySyncOut({
        client,
        sessionId: "pc-agent-1",
        sandboxRoot: "/home/session",
        allowedHostRoot: allowedRoot,
        operations: [
          {
            operationId: "op-bad-symlink-dir-rooted",
            files: [
              {
                sourcePath: "/home/session/workspaces/secret.txt",
                targetPath: throughSymlinkDirTarget,
                kind: "file",
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow(/host symlink escapes root/);

    await expect(
      performFoundrySyncOut({
        client,
        sessionId: "pc-agent-1",
        sandboxRoot: "/home/session",
        operations: [
          {
            operationId: "op-bad-symlink-dir-unrooted",
            files: [
              {
                sourcePath: "/home/session/workspaces/secret.txt",
                targetPath: throughSymlinkDirTarget,
                kind: "file",
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow(/ancestor cannot be a symbolic link/);

    await performFoundrySyncOut({
      client,
      sessionId: "pc-agent-1",
      sandboxRoot: "/home/session",
      allowedHostRoot: allowedRoot,
      operations: [
        {
          operationId: "op-out-1",
          files: [
            {
              sourcePath: "/home/session/workspaces/secret.txt",
              targetPath: hostFile,
              kind: "file",
              mode: 0o600,
            },
          ],
        },
      ],
    });

    expect(await fs.readFile(hostFile, "utf8")).toBe("top-secret-bytes");
    const stat = await fs.stat(hostFile);
    expect(stat.mode & 0o777).toBe(0o600);

    const cappedClient = createFoundryClient({
      config: parseAzureFoundryDriverConfig({
        projectEndpoint: "http://127.0.0.1:8088/api/projects/test",
        authMode: "launcher_token",
        launcherSecret: "sec-1",
        allowLoopbackHttpForTest: true,
      }),
      maxResponseBytes: 128,
      fetchFn: (async () =>
        new Response("x".repeat(512), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as unknown as typeof fetch,
    });
    await expect(cappedClient.ping("pc-agent-1")).rejects.toThrow(/exceeded 128-byte limit/);
  });
});
