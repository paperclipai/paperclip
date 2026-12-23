import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, open, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { configuredEnvironmentProjection } from "../../configured-environment.js";
import { verifyProvisionedGrokExecutable } from "./installation-integrity.js";
import {
  createNativeAcpxDistributionSnapshot,
  NATIVE_ACPX_BOOTSTRAP_NAME,
  type NativeAcpxDistributionEntry,
} from "./native-distribution-integrity.js";
import {
  admitDirectoryOnTrustedLaunchRoot,
  admitOpenFileOnTrustedLaunchRoot,
  isImmutableMountInfoForPath,
  openTrustedLaunchRoot,
  setTrustedLaunchRootProbeForTests,
  TRUSTED_LAUNCH_ROOT_ENV,
} from "./trusted-launch-root.js";

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

describe("trusted launch root (immutable ROM admission)", () => {
  const originalEnv = process.env[TRUSTED_LAUNCH_ROOT_ENV];

  afterEach(() => {
    setTrustedLaunchRootProbeForTests(null);
    if (originalEnv === undefined) delete process.env[TRUSTED_LAUNCH_ROOT_ENV];
    else process.env[TRUSTED_LAUNCH_ROOT_ENV] = originalEnv;
  });

  describe("isImmutableMountInfoForPath", () => {
    const sampleMountInfo = [
      "21 1 8:1 / / rw,relatime - ext4 /dev/vda1 rw",
      "22 21 0:25 / /opt/paperclip/runner ro,nosuid,nodev - erofs /dev/vdb ro",
      "23 22 0:26 / /opt/paperclip/runner/tmp rw,nosuid,nodev - tmpfs tmpfs rw",
      "24 21 0:27 / /opt/paperclip/squash ro,nosuid - squashfs /dev/vdc ro",
      "25 21 0:28 / /opt/paperclip/noexec ro,noexec - erofs /dev/vdd ro",
      "26 21 0:29 / /opt/paperclip/rw-super ro - erofs /dev/vde rw",
      "27 21 0:30 / /opt/paperclip/with\\040space ro - erofs /dev/vdf ro",
    ].join("\n");

    it("accepts read-only exec-permitted erofs and squashfs mounts", () => {
      expect(isImmutableMountInfoForPath(sampleMountInfo, "/opt/paperclip/runner/bin/claude")).toBe(true);
      expect(isImmutableMountInfoForPath(sampleMountInfo, "/opt/paperclip/squash/grok")).toBe(true);
      expect(isImmutableMountInfoForPath(sampleMountInfo, "/opt/paperclip/with space/bin/tool")).toBe(true);
    });

    it("rejects writable, noexec, nested writable, and non-ROM mounts", () => {
      expect(isImmutableMountInfoForPath(sampleMountInfo, "/usr/local/bin/grok")).toBe(false);
      expect(isImmutableMountInfoForPath(sampleMountInfo, "/opt/paperclip/runner2/bin/claude")).toBe(false);
      expect(isImmutableMountInfoForPath(sampleMountInfo, "/opt/paperclip/runner/tmp/evil")).toBe(false);
      expect(isImmutableMountInfoForPath(sampleMountInfo, "/opt/paperclip/noexec/bin/tool")).toBe(false);
      expect(isImmutableMountInfoForPath(sampleMountInfo, "/opt/paperclip/rw-super/bin/tool")).toBe(false);
    });
  });

  it("admits canonical non-writable files inside a verified ROM root and rejects escapes or writable modes", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "paperclip-trusted-rom-")));
    try {
      const rom = join(base, "rom");
      const romSibling = join(base, "rom2");
      const romSymlink = join(base, "rom-link");
      await mkdir(rom, { mode: 0o755 });
      await mkdir(romSibling, { mode: 0o755 });
      await symlink(rom, romSymlink);

      const goodFile = join(rom, "tool");
      const writableFile = join(rom, "writable-tool");
      const siblingFile = join(romSibling, "tool");
      await writeFile(goodFile, "binary", { mode: 0o555 });
      await writeFile(writableFile, "binary", { mode: 0o755 });
      await chmod(writableFile, 0o775);
      await writeFile(siblingFile, "binary", { mode: 0o555 });

      const probe = {
        immutableMount: async (target: string) => target === rom || target.startsWith(`${rom}/`),
        // On Linux, use the real `/proc/self/fd/<fd>` kernel readlink lookup.
        ...(process.platform === "linux"
          ? {}
          : { resolveDescriptorPath: async (_handle: unknown, fallbackPath?: string) => fallbackPath ?? null }),
      };

      // Default real mount check (no probe) must fail closed on a writable temp directory.
      expect(await openTrustedLaunchRoot(rom, null)).toBeNull();
      // Task-configured environment projection must reserve PAPERCLIP_TRUSTED_LAUNCH_ROOT.
      const projected = configuredEnvironmentProjection({
        [TRUSTED_LAUNCH_ROOT_ENV]: rom,
        ALLOWED_TASK_VAR: "ok",
      });
      expect(projected[TRUSTED_LAUNCH_ROOT_ENV]).toBeUndefined();
      expect(projected.ALLOWED_TASK_VAR).toBe("ok");

      expect(await openTrustedLaunchRoot(romSymlink, probe)).toBeNull();
      expect(await openTrustedLaunchRoot(`${rom}/../rom`, probe)).toBeNull();
      expect(await openTrustedLaunchRoot(romSibling, probe)).toBeNull();

      const verifiedRoot = await openTrustedLaunchRoot(rom, probe);
      expect(verifiedRoot).not.toBeNull();
      expect(await admitDirectoryOnTrustedLaunchRoot(rom, verifiedRoot)).not.toBeNull();
      expect(await admitDirectoryOnTrustedLaunchRoot(romSibling, verifiedRoot)).toBeNull();

      const goodHandle = await open(goodFile);
      try {
        const goodStat = await goodHandle.stat({ bigint: true });
        expect(await admitOpenFileOnTrustedLaunchRoot(goodHandle, goodStat, goodFile, verifiedRoot)).toBe(true);
      } finally {
        await goodHandle.close();
      }

      const writableHandle = await open(writableFile);
      try {
        const writableStat = await writableHandle.stat({ bigint: true });
        expect(await admitOpenFileOnTrustedLaunchRoot(writableHandle, writableStat, writableFile, verifiedRoot)).toBe(false);
      } finally {
        await writableHandle.close();
      }

      const siblingHandle = await open(siblingFile);
      try {
        const siblingStat = await siblingHandle.stat({ bigint: true });
        expect(await admitOpenFileOnTrustedLaunchRoot(siblingHandle, siblingStat, siblingFile, verifiedRoot)).toBe(false);
      } finally {
        await siblingHandle.close();
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("skips SHA-256 streaming in verifyProvisionedGrokExecutable on verified ROM and fails closed on writable mounts", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "paperclip-grok-rom-")));
    try {
      const rom = join(base, "rom");
      const outside = join(base, "outside");
      await mkdir(rom, { mode: 0o755 });
      await mkdir(outside, { mode: 0o755 });

      const romBinary = join(rom, "grok");
      const outsideBinary = join(outside, "grok");
      await writeFile(romBinary, "#!/bin/sh\necho rom\n", { mode: 0o555 });
      await writeFile(outsideBinary, "#!/bin/sh\necho outside\n", { mode: 0o555 });

      process.env[TRUSTED_LAUNCH_ROOT_ENV] = rom;
      setTrustedLaunchRootProbeForTests({
        immutableMount: async (target) => target === rom || target.startsWith(`${rom}/`),
        resolveDescriptorPath: async (_handle, fallbackPath) => fallbackPath ?? null,
      });

      const verified = await verifyProvisionedGrokExecutable(romBinary);
      expect(verified.path).toBe(romBinary);
      expect(verified.environmentVariable).toBe("PAPERCLIP_GROK_VERIFIED_EXECUTABLE");

      // Outside the ROM root, falls back to full SHA-256 verification and rejects mismatched bytes.
      await expect(verifyProvisionedGrokExecutable(outsideBinary)).rejects.toThrow(/digest mismatch/i);

      // Group-writable file inside the ROM falls back to full SHA-256 verification and rejects.
      await chmod(romBinary, 0o775);
      await expect(verifyProvisionedGrokExecutable(romBinary)).rejects.toThrow(/digest mismatch/i);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("admits native ACPX distributions in place on verified ROM without store copy or per-spawn SHA-256, and fails closed on size mismatch", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "paperclip-native-rom-")));
    try {
      const rom = join(base, "rom");
      const dist = join(rom, "antigravity");
      await mkdir(dist, { recursive: true, mode: 0o755 });

      const binBytes = Buffer.from("#!/bin/sh\nprintf 'ok:%s' \"${PAPERCLIP_TRUSTED_LAUNCH_ROOT:-unset}\"\n");
      const binPath = join(dist, "bin");
      await writeFile(binPath, binBytes, { mode: 0o555 });

      // Intentionally pin a synthetic sha256 that differs from binBytes to prove
      // ROM admission skips full-byte hashing while still enforcing exact size.
      const entries: NativeAcpxDistributionEntry[] = [
        { path: "bin", sha256: "a".repeat(64), size: binBytes.length, executable: true },
      ];
      const closureSha = sha256(JSON.stringify(entries));
      const manifestPath = join(dist, "manifest.json");
      await writeFile(manifestPath, JSON.stringify({ entries }), { mode: 0o444 });

      process.env[TRUSTED_LAUNCH_ROOT_ENV] = rom;
      setTrustedLaunchRootProbeForTests({
        immutableMount: async (target) => target === rom || target.startsWith(`${rom}/`),
        ...(process.platform === "linux"
          ? {}
          : { resolveDescriptorPath: async (_handle, fallbackPath) => fallbackPath ?? null }),
      });

      const snapshot = await createNativeAcpxDistributionSnapshot(
        {
          distributionRoot: dist,
          manifestPath,
          expectedClosureSha256: closureSha,
          executable: "bin",
          fixedArguments: ["--acp"],
        },
        entries,
      );
      try {
        expect(snapshot.distributionRoot).toBe(dist);
        const bootstrapSource = snapshot.bootstrap.toString("utf8");
        expect(bootstrapSource).toContain("delete env.PAPERCLIP_TRUSTED_LAUNCH_ROOT");
        expect(bootstrapSource).toContain(`opened.size!==${BigInt(binBytes.length)}n`);
        expect(bootstrapSource).not.toContain('createHash("sha256")');

        const bootstrapPath = join(snapshot.snapshot.roots[0]!, NATIVE_ACPX_BOOTSTRAP_NAME);
        const run1 = spawnSync(process.execPath, [bootstrapPath], {
          encoding: "utf8",
          env: { ...process.env, [TRUSTED_LAUNCH_ROOT_ENV]: rom },
        });
        if (process.platform === "linux") {
          // On Linux, the generated bootstrap enforces real statfsSync(erofs|squashfs),
          // so a writable tmpdir fails closed even after test-probe admission.
          expect(run1.status).not.toBe(0);
          expect(run1.stderr).toContain("Native ACPX executable changed before spawn");
        } else {
          expect(run1.status).toBe(0);
          expect(run1.stdout).toBe("ok:unset");
        }

        // Replacing the binary with a same-sized file (new inode) must be rejected by the bootstrap.
        await unlink(binPath);
        const replacementBytes = Buffer.from("#!/bin/sh\nprintf 'no:%s' \"${PAPERCLIP_TRUSTED_LAUNCH_ROOT:-unset}\"\n");
        expect(replacementBytes.length).toBe(binBytes.length);
        await writeFile(binPath, replacementBytes, { mode: 0o555 });
        const run2 = spawnSync(process.execPath, [bootstrapPath], {
          encoding: "utf8",
          env: { ...process.env, [TRUSTED_LAUNCH_ROOT_ENV]: rom },
        });
        expect(run2.status).not.toBe(0);
        expect(run2.stderr).toContain("Native ACPX executable changed before spawn");
      } finally {
        await snapshot.commandDirectory.close();
        await snapshot.snapshot.close();
      }

      // A size mismatch must fail closed (falling back to full store hashing and rejecting).
      const wrongSizeEntries: NativeAcpxDistributionEntry[] = [
        { path: "bin", sha256: "a".repeat(64), size: binBytes.length + 1, executable: true },
      ];
      const wrongClosureSha = sha256(JSON.stringify(wrongSizeEntries));
      await expect(
        createNativeAcpxDistributionSnapshot(
          {
            distributionRoot: dist,
            manifestPath,
            expectedClosureSha256: wrongClosureSha,
            executable: "bin",
            fixedArguments: ["--acp"],
          },
          wrongSizeEntries,
        ),
      ).rejects.toThrow(/identity is invalid/i);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
