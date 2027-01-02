import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOpenCodeRuntimePack, extractCrossArchLinuxRuntime, extractRunnerArtifactsImage, installMacRuntime, packageCrossArchLinuxRuntime, packageRemoteRuntime, verifyMacRuntime, verifyRemoteRuntime } from "./macos-runner-runtime.mjs";

const sourceRevision = "a".repeat(40), target = "darwin-arm64";
const sha = value => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
  : value && typeof value === "object" ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}` : JSON.stringify(value);

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mac-runtime-build-"))); t.after(() => rmSync(root, { recursive: true, force: true }));
  const runtime = join(root, target), input = join(root, "input"), output = join(root, "output");
  mkdirSync(join(runtime, "bin"), { recursive: true }); mkdirSync(join(runtime, "provider-pack")); mkdirSync(input);
  const binary = Buffer.alloc(64); binary.writeUInt32LE(0xfeedfacf, 0); binary.writeUInt32LE(0x100000c, 4);
  writeFileSync(join(runtime, "bin/paperclip-runnerd"), binary, { mode: 0o755 });
  const payload = { runnerSourceRevision: sourceRevision, target: { platform: "darwin", architecture: "arm64" }, pins: { opencode: "1.18.34" } };
  const pack = { schema: "paperclip-runner/remote-provider-pack/v1", payload, digest: sha(canonical(payload)) };
  writeFileSync(join(runtime, "provider-pack/provider-pack.json"), JSON.stringify(pack));
  const metadata = { schema: "paperclip.runner.remote-runtime.v1", sourceRevision, target, runtimeInputsDigest: `sha256:${"b".repeat(64)}`, providerPackDigest: pack.digest, runnerSha256: sha(binary) };
  writeFileSync(join(runtime, "runtime.json"), JSON.stringify(metadata));
  execFileSync("tar", ["-czf", join(input, `${target}.tar.gz`), "-C", root, target], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  writeFileSync(join(input, `${target}.json`), JSON.stringify({ ...metadata, archiveSha256: sha(readFileSync(join(input, `${target}.tar.gz`))) }));
  return { runtime, input, output, metadata };
}

test("installs the native runtime into a Linux controller layout without executing a Mac binary", t => {
  const f = fixture(t);
  assert.equal(installMacRuntime({ ...f, sourceRevision }), true);
  assert.deepEqual(verifyMacRuntime(join(f.output, target), sourceRevision), f.metadata);
});

test("rejects a runtime archive from another Core source", t => {
  const f = fixture(t);
  assert.throws(() => installMacRuntime({ ...f, sourceRevision: "b".repeat(40) }), /source or digest/);
});

test("rejects corrupted archive bytes before extraction", t => {
  const f = fixture(t); writeFileSync(join(f.input, `${target}.tar.gz`), "corrupt");
  assert.throws(() => installMacRuntime({ ...f, sourceRevision }), /source or digest/);
});

test("keeps an ordinary local Docker build usable without optional runtime inputs", t => {
  const f = fixture(t); rmSync(join(f.input, `${target}.json`)); rmSync(join(f.input, `${target}.tar.gz`));
  assert.equal(installMacRuntime({ ...f, sourceRevision }), false);
});

test("does not silently drop an incomplete runtime input", t => {
  const f = fixture(t); rmSync(join(f.input, `${target}.json`));
  assert.throws(() => installMacRuntime({ ...f, sourceRevision }), /Unexpected remote runtime input/);
});

test("reuses a previous source only when its immutable runtime inputs match", t => {
  const f = fixture(t);
  assert.equal(installMacRuntime({ ...f, sourceRevision: "c".repeat(40), inputsDigest: f.metadata.runtimeInputsDigest }), true);
});

test("rejects a cached runtime built from other inputs", t => {
  const f = fixture(t);
  assert.throws(() => installMacRuntime({ ...f, sourceRevision, inputsDigest: `sha256:${"d".repeat(64)}` }), /source or digest/);
});

test("the OpenCode runtime keeps its sealed artifacts and excludes unrelated harness distributions", t => {
  const f = fixture(t), source = join(f.runtime, "provider-pack"), destination = join(f.runtime, "minimal-pack");
  mkdirSync(join(source, "dist")); mkdirSync(join(source, "node_modules/unrelated"), { recursive: true });
  writeFileSync(join(source, "dist/proxy.cjs"), "qualified proxy");
  writeFileSync(join(source, "node_modules/unrelated/runtime"), "unrelated harness");
  const file = join(source, "provider-pack.json"), pack = JSON.parse(readFileSync(file, "utf8"));
  for (const [name, pin] of Object.entries({ acpx: "acpx", "@agentclientprotocol/claude-agent-acp": "claudeAcp",
    "@agentclientprotocol/codex-acp": "codexAcp", "opencode-ai": "opencode" })) {
    const directory = join(source, "node_modules", name);
    mkdirSync(directory, { recursive: true });
    pack.payload.pins[pin] ??= "1.0.0";
    writeFileSync(join(directory, "package.json"), JSON.stringify({ name, version: pack.payload.pins[pin] }));
  }
  pack.payload.artifacts = { opencodeProxy: { path: "dist/proxy.cjs", sha256: sha("qualified proxy") } };
  pack.payload.providers = { kimi: { path: "provider-assets/kimi/darwin-arm64" } };
  pack.digest = sha(canonical(pack.payload)); writeFileSync(file, JSON.stringify(pack));
  const result = createOpenCodeRuntimePack(source, destination);
  assert.equal(readFileSync(join(destination, "dist/proxy.cjs"), "utf8"), "qualified proxy");
  assert.equal(existsSync(join(destination, "node_modules/unrelated")), false);
  assert.equal(result.payload.providers, undefined);
  assert.equal(result.digest, sha(canonical(result.payload)));
  for (const name of ["acpx", "@agentclientprotocol/claude-agent-acp", "@agentclientprotocol/codex-acp", "opencode-ai"]) {
    assert.deepEqual(JSON.parse(readFileSync(join(destination, "node_modules", name, "package.json"), "utf8")),
      JSON.parse(readFileSync(join(source, "node_modules", name, "package.json"), "utf8")));
  }
});

function elfHeader(machine) {
  const binary = Buffer.alloc(64);
  binary[0] = 0x7f; binary[1] = 0x45; binary[2] = 0x4c; binary[3] = 0x46;
  binary[4] = 2; binary[5] = 1;
  binary.writeUInt16LE(machine, 18);
  return binary;
}

function linuxSourceFixture(t, { architecture = "arm64", revision = "e".repeat(40), runnerInputsDigest = "f".repeat(64) } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "linux-runtime-src-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const packDir = join(root, "provider-pack");
  mkdirSync(join(packDir, "dist"), { recursive: true });
  writeFileSync(join(packDir, "dist/proxy.cjs"), "qualified proxy");
  const pins = { opencode: "1.18.34", acpx: "0.5.0", claudeAcp: "0.1.0", codexAcp: "0.2.0" };
  for (const [name, pin] of Object.entries({ acpx: "acpx", "@agentclientprotocol/claude-agent-acp": "claudeAcp",
    "@agentclientprotocol/codex-acp": "codexAcp", "opencode-ai": "opencode" })) {
    const directory = join(packDir, "node_modules", name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "package.json"), JSON.stringify({ name, version: pins[pin] }));
  }
  const payload = {
    runnerSourceRevision: revision,
    runnerInputsDigest,
    target: { platform: "linux", architecture },
    pins,
    artifacts: { opencodeProxy: { path: "dist/proxy.cjs", sha256: sha("qualified proxy") } },
    providers: { kimi: { path: `provider-assets/kimi/linux-${architecture}` } },
  };
  writeFileSync(join(packDir, "provider-pack.json"), JSON.stringify({
    schema: "paperclip-runner/remote-provider-pack/v1",
    payload,
    digest: sha(canonical(payload)),
  }));
  const runnerBinary = join(root, "paperclip-runnerd");
  writeFileSync(runnerBinary, elfHeader(architecture === "arm64" ? 183 : 62), { mode: 0o755 });
  return { root, packDir, runnerBinary, revision, runnerInputsDigest };
}

test("packages a cross-arch linux-arm64 runtime alongside darwin-arm64 and installs both", t => {
  const f = fixture(t);
  const linux = linuxSourceFixture(t, { architecture: "arm64" });
  const inputsDigest = f.metadata.runtimeInputsDigest;
  const linuxMeta = packageRemoteRuntime({
    target: "linux-arm64",
    providerPack: linux.packDir,
    runnerBinary: linux.runnerBinary,
    sourceRevision: linux.revision,
    output: f.input,
    inputsDigest,
    expectRunnerInputsDigest: linux.runnerInputsDigest,
  });
  assert.equal(linuxMeta.target, "linux-arm64");
  assert.equal(existsSync(join(f.input, "darwin-arm64.json")), true);
  assert.equal(existsSync(join(f.input, "linux-arm64.json")), true);
  assert.equal(existsSync(join(f.input, "linux-arm64.tar.gz")), true);

  assert.equal(installMacRuntime({ input: f.input, output: f.output, sourceRevision: "c".repeat(40), inputsDigest }), true);
  assert.deepEqual(verifyMacRuntime(join(f.output, "darwin-arm64"), sourceRevision, inputsDigest), f.metadata);
  assert.deepEqual(verifyRemoteRuntime(join(f.output, "linux-arm64"), linux.revision, inputsDigest, "linux-arm64"), linuxMeta);
});

test("rejects packaging a cross-arch runtime with mismatched runner inputs or binary arch without removing siblings", t => {
  const f = fixture(t);
  const linux = linuxSourceFixture(t, { architecture: "arm64" });
  const inputsDigest = f.metadata.runtimeInputsDigest;
  assert.throws(() => packageRemoteRuntime({
    target: "linux-arm64",
    providerPack: linux.packDir,
    runnerBinary: linux.runnerBinary,
    sourceRevision: linux.revision,
    output: f.input,
    inputsDigest,
    expectRunnerInputsDigest: "0".repeat(64),
  }), /runner inputs digest mismatch/);
  assert.equal(existsSync(join(f.input, "darwin-arm64.json")), true);
  assert.equal(existsSync(join(f.input, "darwin-arm64.tar.gz")), true);

  writeFileSync(linux.runnerBinary, elfHeader(62), { mode: 0o755 });
  assert.throws(() => packageRemoteRuntime({
    target: "linux-arm64",
    providerPack: linux.packDir,
    runnerBinary: linux.runnerBinary,
    sourceRevision: linux.revision,
    output: f.input,
    inputsDigest,
    expectRunnerInputsDigest: linux.runnerInputsDigest,
  }), /linux-arm64 runtime source, target, pin or digest mismatch/);
  assert.equal(existsSync(join(f.input, "darwin-arm64.json")), true);
  assert.equal(existsSync(join(f.input, "linux-arm64.json")), false);
  assert.equal(existsSync(join(f.input, "linux-arm64.tar.gz")), false);
});

test("rolls back already-extracted targets if a second archive fails post-extraction verification", t => {
  const f = fixture(t);
  const linux = linuxSourceFixture(t, { architecture: "arm64" });
  const inputsDigest = f.metadata.runtimeInputsDigest;
  packageRemoteRuntime({
    target: "linux-arm64",
    providerPack: linux.packDir,
    runnerBinary: linux.runnerBinary,
    sourceRevision: linux.revision,
    output: f.input,
    inputsDigest,
  });
  // Tamper the second archive's inner binary while keeping archiveSha256 valid so
  // pre-extraction checks pass, darwin-arm64 extracts first, and linux-arm64 fails
  // post-extraction verification, exercising the rollback cleanup path.
  const tamperRoot = realpathSync(mkdtempSync(join(tmpdir(), "linux-runtime-tamper-")));
  t.after(() => rmSync(tamperRoot, { recursive: true, force: true }));
  execFileSync("tar", ["-xzf", join(f.input, "linux-arm64.tar.gz"), "-C", tamperRoot]);
  writeFileSync(join(tamperRoot, "linux-arm64/bin/paperclip-runnerd"), Buffer.concat([elfHeader(183), Buffer.from("tampered")]), { mode: 0o755 });
  execFileSync("tar", ["-czf", join(f.input, "linux-arm64.tar.gz"), "-C", tamperRoot, "linux-arm64"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const linuxMetaPath = join(f.input, "linux-arm64.json");
  const linuxMeta = JSON.parse(readFileSync(linuxMetaPath, "utf8"));
  linuxMeta.archiveSha256 = sha(readFileSync(join(f.input, "linux-arm64.tar.gz")));
  writeFileSync(linuxMetaPath, JSON.stringify(linuxMeta, null, 2) + "\n");

  assert.throws(() => installMacRuntime({ input: f.input, output: f.output, sourceRevision, inputsDigest }), /linux-arm64 runtime source, target, pin or digest mismatch/);
  assert.equal(existsSync(join(f.output, "darwin-arm64")), false);
  assert.equal(existsSync(join(f.output, "linux-arm64")), false);
});

test("packageCrossArchLinuxRuntime maps amd64 -> linux-arm64 and arm64 -> linux-x64 from the verified runner image", t => {
  const image = `ghcr.io/paperclipai/paperclip-runner@sha256:${"c".repeat(64)}`;
  assert.equal(extractRunnerArtifactsImage(`runner-artifacts=docker-image://${image}`), image);
  assert.throws(() => extractRunnerArtifactsImage("runner-artifacts=docker-image://evil.example/runner:latest"), /Missing verified/);

  for (const [arch, expectedPlatform, expectedArch, expectedTarget] of [
    ["amd64", "linux/arm64", "arm64", "linux-arm64"],
    ["arm64", "linux/amd64", "x64", "linux-x64"],
  ]) {
    const f = fixture(t);
    const linux = linuxSourceFixture(t, { architecture: expectedArch });
    const calls = [];
    const metadata = packageCrossArchLinuxRuntime({
      arch,
      runnerBuildContexts: `runner-artifacts=docker-image://${image}`,
      runnerInputsDigest: linux.runnerInputsDigest,
      runtimeInputsDigest: f.metadata.runtimeInputsDigest,
      output: f.input,
      extract: ({ platform, runnerImage, stageDir, dockerfilePath }) => {
        calls.push({ platform, runnerImage, dockerfile: readFileSync(dockerfilePath, "utf8") });
        cpSync(linux.packDir, join(stageDir, "provider-pack"), { recursive: true });
        copyFileSync(linux.runnerBinary, join(stageDir, "paperclip-runnerd"));
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].platform, expectedPlatform);
    assert.equal(calls[0].runnerImage, image);
    assert.match(calls[0].dockerfile, /FROM --platform=\$TARGETPLATFORM runner AS source/);
    assert.equal(metadata.target, expectedTarget);
    assert.equal(existsSync(join(f.input, `${expectedTarget}.json`)), true);
    assert.equal(existsSync(join(f.input, `${expectedTarget}.tar.gz`)), true);
  }
});

test("extractCrossArchLinuxRuntime streams a buildx tar archive into stageDir and propagates docker failures", t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cross-linux-tar-extract-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binDir = join(root, "bin");
  const payloadDir = join(root, "payload");
  const stageDir = join(root, "stage");
  const emptyDir = join(root, "empty");
  const argsFile = join(root, "docker-args.txt");
  const dockerfilePath = join(root, "Dockerfile");
  mkdirSync(binDir);
  mkdirSync(join(payloadDir, "provider-pack"), { recursive: true });
  mkdirSync(stageDir);
  mkdirSync(emptyDir);
  writeFileSync(dockerfilePath, "FROM scratch\n");
  writeFileSync(join(payloadDir, "paperclip-runnerd"), "runner-bytes", { mode: 0o755 });
  writeFileSync(join(payloadDir, "provider-pack/provider-pack.json"), '{"ok":true}');

  const fakeDocker = join(binDir, "docker");
  writeFileSync(fakeDocker, [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `printf '%s\\n' "$@" > ${JSON.stringify(argsFile)}`,
    'echo "buildx progress on stderr" >&2',
    `tar -cf - -C ${JSON.stringify(payloadDir)} paperclip-runnerd provider-pack`,
    'exit "${FAKE_DOCKER_EXIT:-0}"',
  ].join("\n"), { mode: 0o755 });

  const prevPath = process.env.PATH ?? "";
  const prevExit = process.env.FAKE_DOCKER_EXIT;
  process.env.PATH = `${binDir}:${prevPath}`;
  t.after(() => {
    process.env.PATH = prevPath;
    if (prevExit === undefined) delete process.env.FAKE_DOCKER_EXIT;
    else process.env.FAKE_DOCKER_EXIT = prevExit;
  });

  const runnerImage = `ghcr.io/paperclipai/paperclip-runner@sha256:${"c".repeat(64)}`;
  extractCrossArchLinuxRuntime({
    platform: "linux/amd64",
    runnerImage,
    stageDir,
    emptyDir,
    dockerfilePath,
  });

  assert.deepEqual(readFileSync(argsFile, "utf8").trim().split("\n"), [
    "buildx", "build",
    "--platform", "linux/amd64",
    "--build-context", `runner=docker-image://${runnerImage}`,
    "--file", dockerfilePath,
    "--output", "type=tar,dest=-",
    emptyDir,
  ]);
  assert.equal(readFileSync(join(stageDir, "paperclip-runnerd"), "utf8"), "runner-bytes");
  assert.equal(readFileSync(join(stageDir, "provider-pack/provider-pack.json"), "utf8"), '{"ok":true}');

  process.env.FAKE_DOCKER_EXIT = "1";
  assert.throws(() => extractCrossArchLinuxRuntime({
    platform: "linux/amd64",
    runnerImage,
    stageDir,
    emptyDir,
    dockerfilePath,
  }));
});
