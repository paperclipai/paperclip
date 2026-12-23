import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_REMOTE_PROVIDER_PACK, resolveRemoteOpenCodeArtifacts } from "./remote-opencode-runtime.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const hash = (bytes: string | Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
  : value && typeof value === "object" ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}` : JSON.stringify(value);

function binaryHeaderFor(target: "darwin-arm64" | "linux-arm64" | "linux-x64"): Buffer {
  const binary = Buffer.alloc(64);
  if (target === "darwin-arm64") {
    binary.writeUInt32LE(0xfeedfacf, 0);
    binary.writeUInt32LE(0x100000c, 4);
    return binary;
  }
  binary[0] = 0x7f; binary[1] = 0x45; binary[2] = 0x4c; binary[3] = 0x46;
  binary[4] = 2; binary[5] = 1;
  binary.writeUInt16LE(target === "linux-arm64" ? 183 : 62, 18);
  return binary;
}

async function fixture(
  stdout = "Darwin\narm64\n",
  options: {
    target?: "darwin-arm64" | "linux-arm64" | "linux-x64";
    hostPlatform?: { platform: string; architecture: string };
  } = {},
) {
  const target = options.target ?? "darwin-arm64";
  const [platform, architecture] = target.split("-") as ["darwin" | "linux", "arm64" | "x64"];
  const root = await realpath(await mkdtemp(join(tmpdir(), "opencode-ssh-artifacts-"))); roots.push(root);
  const runtime = join(root, target), providerPack = join(runtime, "provider-pack"), runnerBinary = join(runtime, "bin/paperclip-runnerd");
  await mkdir(providerPack, { recursive: true }); await mkdir(join(runtime, "bin"));
  const binary = binaryHeaderFor(target);
  await writeFile(runnerBinary, binary, { mode: 0o755 });
  const payload = { runnerSourceRevision: "a".repeat(40), target: { platform, architecture } };
  const digest = hash(canonical(payload));
  await writeFile(join(providerPack, "provider-pack.json"), JSON.stringify({ schema: "paperclip-runner/remote-provider-pack/v1", digest, payload }));
  await writeFile(join(runtime, "runtime.json"), JSON.stringify({ schema: "paperclip.runner.remote-runtime.v1", target, sourceRevision: "a".repeat(40), providerPackDigest: digest, runnerSha256: hash(binary) }));
  const execute = vi.fn().mockResolvedValue({ stdout, stderr: "", exitCode: 0, timedOut: false });
  return { runtime, runnerBinary, providerPack, execute, input: { runner: { execute } as unknown as CommandManagedRuntimeRunner,
    remoteCwd: "/workspace", runtimeRoot: root, ...(options.hostPlatform ? { hostPlatform: options.hostPlatform } : {}) } };
}

it.each([undefined, DEFAULT_REMOTE_PROVIDER_PACK])("selects the Mac daemon and pack instead of the inherited Linux default %s", async configuredProviderPack => {
  const f = await fixture();
  await expect(resolveRemoteOpenCodeArtifacts({ ...f.input, configuredProviderPack })).resolves.toEqual({ runnerBinary: f.runnerBinary, providerPack: f.providerPack });
  expect(f.execute).toHaveBeenCalledWith(expect.objectContaining({ command: "sh", bypassSession: true, timeoutMs: 60_000 }));
});

it("leaves same-architecture and non-Linux-controller Linux SSH runtime selection unchanged", async () => {
  const sameX64 = await fixture("Linux\nx86_64\n", { target: "linux-arm64", hostPlatform: { platform: "linux", architecture: "x64" } });
  await expect(resolveRemoteOpenCodeArtifacts(sameX64.input)).resolves.toBeNull();
  const sameArm64 = await fixture("Linux\naarch64\n", { target: "linux-x64", hostPlatform: { platform: "linux", architecture: "arm64" } });
  await expect(resolveRemoteOpenCodeArtifacts(sameArm64.input)).resolves.toBeNull();
  const darwinController = await fixture("Linux\naarch64\n", { target: "linux-arm64", hostPlatform: { platform: "darwin", architecture: "arm64" } });
  await expect(resolveRemoteOpenCodeArtifacts(darwinController.input)).resolves.toBeNull();
});

it.each([
  { stdout: "Linux\naarch64\n", target: "linux-arm64" as const, hostPlatform: { platform: "linux", architecture: "x64" } },
  { stdout: "Linux\narm64\n", target: "linux-arm64" as const, hostPlatform: { platform: "linux", architecture: "x64" } },
  { stdout: "Linux\nx86_64\n", target: "linux-x64" as const, hostPlatform: { platform: "linux", architecture: "arm64" } },
  { stdout: "Linux\namd64\n", target: "linux-x64" as const, hostPlatform: { platform: "linux", architecture: "arm64" } },
])("selects the cross-arch $target daemon and pack for $stdout on a $hostPlatform.architecture Linux controller", async ({ stdout, target, hostPlatform }) => {
  const f = await fixture(stdout, { target, hostPlatform });
  await expect(resolveRemoteOpenCodeArtifacts({ ...f.input, configuredProviderPack: DEFAULT_REMOTE_PROVIDER_PACK }))
    .resolves.toEqual({ runnerBinary: f.runnerBinary, providerPack: f.providerPack });
});

it.each(["missing", "daemon", "wrong-arch", "source", "pack", "target", "permissions"])("rejects an unavailable or changed linux-arm64 runtime: %s", async failure => {
  const f = await fixture("Linux\naarch64\n", { target: "linux-arm64", hostPlatform: { platform: "linux", architecture: "x64" } });
  if (failure === "missing") await rm(join(f.runtime, "runtime.json"));
  if (failure === "daemon") await writeFile(f.runnerBinary, "different bytes");
  if (failure === "wrong-arch") await writeFile(f.runnerBinary, binaryHeaderFor("linux-x64"), { mode: 0o755 });
  if (failure === "permissions") await chmod(f.runnerBinary, 0o644);
  if (["source", "pack", "target"].includes(failure)) {
    const file = join(f.runtime, "runtime.json"), metadata = JSON.parse(await readFile(file, "utf8"));
    if (failure === "source") metadata.sourceRevision = "b".repeat(40);
    if (failure === "pack") metadata.providerPackDigest = hash("different pack");
    if (failure === "target") metadata.target = "linux-x64";
    await writeFile(file, JSON.stringify(metadata));
  }
  await expect(resolveRemoteOpenCodeArtifacts(f.input)).rejects.toThrow("verified linux-arm64");
});

it.each([{ configuredProviderPack: "/operator/pack" }, { configuredRunner: "/operator/runnerd" }])("preserves explicit operator runtime selection %j", async override => {
  const f = await fixture();
  await expect(resolveRemoteOpenCodeArtifacts({ ...f.input, ...override })).resolves.toBeNull();
  expect(f.execute).not.toHaveBeenCalled();
});

it.each(["missing", "daemon", "source", "pack", "target", "permissions"])("rejects an unavailable or changed runtime: %s", async failure => {
  const f = await fixture();
  if (failure === "missing") await rm(join(f.runtime, "runtime.json"));
  if (failure === "daemon") await writeFile(f.runnerBinary, "different bytes");
  if (failure === "permissions") await chmod(f.runnerBinary, 0o644);
  if (["source", "pack", "target"].includes(failure)) {
    const file = join(f.runtime, "runtime.json"), metadata = JSON.parse(await readFile(file, "utf8"));
    if (failure === "source") metadata.sourceRevision = "b".repeat(40);
    if (failure === "pack") metadata.providerPackDigest = hash("different pack");
    if (failure === "target") metadata.target = "linux-x64";
    await writeFile(file, JSON.stringify(metadata));
  }
  await expect(resolveRemoteOpenCodeArtifacts(f.input)).rejects.toThrow("verified darwin-arm64");
});

it("does not launch with a controller binary when the SSH platform probe times out", async () => {
  const f = await fixture(); f.execute.mockResolvedValue({ stdout: "", stderr: "", exitCode: null, timedOut: true });
  await expect(resolveRemoteOpenCodeArtifacts(f.input)).rejects.toThrow("could not identify");
});

it("does not advertise Intel Mac qualification", async () => {
  const f = await fixture("Darwin\nx86_64\n");
  await expect(resolveRemoteOpenCodeArtifacts(f.input)).rejects.toThrow("requires Apple Silicon");
});
