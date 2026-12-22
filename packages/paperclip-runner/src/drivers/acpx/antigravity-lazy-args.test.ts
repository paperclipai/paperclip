import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyNativeAcpxInstallation } from "./installation-integrity.js";
import { NATIVE_ACPX_STORE_ROOT_ENV } from "./native-distribution-integrity.js";

const tempDirs: string[] = [];

async function makeWritableRecursive(dir: string): Promise<void> {
  await chmod(dir, 0o700).catch(() => undefined);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await makeWritableRecursive(full);
    else await chmod(full, 0o600).catch(() => undefined);
  }
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map(async dir => {
    await makeWritableRecursive(dir);
    await rm(dir, { recursive: true, force: true });
  }));
});

async function createRealDistributionFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-acpx-lazy-args-")));
  tempDirs.push(root);
  const distRoot = join(root, "dist");
  const storeRoot = join(root, "store");
  await mkdir(join(distRoot, "bin"), { recursive: true, mode: 0o700 });
  await mkdir(storeRoot, { recursive: true, mode: 0o700 });
  vi.stubEnv(NATIVE_ACPX_STORE_ROOT_ENV, storeRoot);

  const scriptPath = join(distRoot, "bin", "fake-agy.sh");
  const scriptContent = Buffer.from("#!/bin/sh\nprintf '%s\\n' \"$@\"\n", "utf8");
  await writeFile(scriptPath, scriptContent, { mode: 0o755 });
  await chmod(scriptPath, 0o755);

  const entries = [{
    path: "bin/fake-agy.sh",
    sha256: createHash("sha256").update(scriptContent).digest("hex"),
    size: scriptContent.length,
    executable: true,
  }];
  const expectedClosureSha256 = createHash("sha256").update(JSON.stringify(entries)).digest("hex");
  const manifestPath = join(distRoot, ".paperclip-antigravity-closure.json");
  await writeFile(manifestPath, JSON.stringify({ entries }), { mode: 0o600 });

  return {
    distributionRoot: distRoot,
    manifestPath,
    expectedClosureSha256,
    executable: "bin/fake-agy.sh",
    fixedArguments: ["--acp"],
    storeFamily: "antigravity-test",
  };
}

describe("verifyNativeAcpxInstallation lazy resolveExtraArguments", () => {
  it("defers extra-argument resolution until openCommand, passes them to the verified launch, and rejects invalid arguments", async () => {
    const spec = await createRealDistributionFixture();
    let resolveCalls = 0;
    let currentExtraArgs: string[] = ["--gemini-dir", "/private/state-1", "--yolo"];

    const verified = await verifyNativeAcpxInstallation(spec, {
      resolveExtraArguments: () => {
        resolveCalls += 1;
        return currentExtraArgs;
      },
    });
    // Late resolution: callback must NOT be invoked during verification.
    expect(resolveCalls).toBe(0);

    const lease = await verified.openCommand();
    try {
      expect(resolveCalls).toBe(1);
      const child = lease.spawn([], { cwd: spec.distributionRoot, env: { PATH: process.env.PATH } });
      expect(child.stdout).toBeTruthy();
      const stdout = await new Promise<string>((resolve, reject) => {
        let out = "";
        child.stdout?.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code !== 0) reject(new Error(`fake-agy exited with ${code}`));
          else resolve(out);
        });
      });
      expect(stdout.trim().split("\n")).toEqual(["--acp", "--gemini-dir", "/private/state-1", "--yolo"]);
    } finally {
      await lease.close();
    }

    // Rejects invalid arguments (NUL byte or > 64 entries) before creating a snapshot.
    currentExtraArgs = ["--bad\0arg"];
    await expect(verified.openCommand()).rejects.toThrow("Native ACPX launch arguments are invalid");

    currentExtraArgs = Array.from({ length: 65 }, (_, i) => `--arg-${i}`);
    await expect(verified.openCommand()).rejects.toThrow("Native ACPX launch arguments are invalid");
  });
});
