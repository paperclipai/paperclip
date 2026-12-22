import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
const workflow = readFileSync(path.join(root, ".github/workflows/docker.yml"), "utf8");
const scriptPath = path.join(root, "scripts/docker-pid1-prewarm.sh");

function writeExecutable(file, content) {
  writeFileSync(file, content, "utf8");
  chmodSync(file, 0o755);
}

test("docker.yml pre-warms tiny base probe image, inspects pushed OCI entrypoint without docker pull, and runs assert-orphan-reaping.sh", () => {
  const leg = workflow.split("\n  build-and-push:\n")[1].split("\n  publication_verification:\n")[0];
  const steps = leg.split(/\n(?=      - name: )/);
  const step = (name) => {
    const found = steps.find((item) => item.startsWith(`      - name: ${name}\n`));
    assert.ok(found, `missing step: ${name}`);
    return found;
  };
  const order = (name) => steps.indexOf(step(name));

  const prewarm = step("Pre-warm base layers for PID 1 probe");
  assert.match(prewarm, /if: steps\.promote\.outputs\.digest == '' && vars\.CORE_RELEASE_AWS_ENABLED == 'true' && github\.repository == 'paperclipai\/paperclip' && github\.repository_id == '1170821064' && github\.event_name == 'push' && github\.ref == 'refs\/heads\/master'/);
  assert.match(prewarm, /continue-on-error: true/);
  assert.match(prewarm, /CACHE_REF: ghcr\.io\/\$\{\{ github\.repository \}\}:buildcache-\$\{\{ matrix\.arch \}\}/);
  assert.match(prewarm, /PROBE_IMAGE: paperclip-pid1-probe:\$\{\{ matrix\.arch \}\}/);
  assert.match(prewarm, /run: bash scripts\/docker-pid1-prewarm\.sh start/);
  assert.ok(order("Docker meta") < order("Pre-warm base layers for PID 1 probe"));
  assert.ok(order("Pre-warm base layers for PID 1 probe") < order("Build and push by digest"));

  const probe = step("Verify PID 1 reaps orphaned processes");
  assert.doesNotMatch(probe, /docker pull/);
  assert.match(probe, /bash scripts\/docker-pid1-prewarm\.sh stop 15/);
  assert.match(probe, /docker buildx imagetools inspect "\$IMAGE_NAME@\$IMAGE_DIGEST" --format '\{\{json \.Image\}\}'/);
  assert.match(probe, /bash scripts\/docker-pid1-prewarm\.sh ensure "\$probe_image"/);
  assert.match(probe, /docker run --rm -i --pull never --platform "\$PLATFORM"/);
  assert.match(probe, /--entrypoint \/usr\/bin\/tini/);
  assert.match(probe, /"\$probe_image" -s -- docker-entrypoint\.sh sh -s < scripts\/assert-orphan-reaping\.sh/);
  assert.ok(probe.indexOf("docker-pid1-prewarm.sh stop") < probe.indexOf("docker buildx imagetools inspect"));
  assert.ok(probe.indexOf("docker buildx imagetools inspect") < probe.indexOf("docker-pid1-prewarm.sh ensure"));
  assert.ok(probe.indexOf("docker-pid1-prewarm.sh ensure") < probe.indexOf("docker run --rm -i --pull never"));

  const cleanup = step("Stop background base-layer pre-warm if still running");
  assert.match(cleanup, /if: always\(\)/);
  assert.match(cleanup, /continue-on-error: true/);
  assert.match(cleanup, /run: bash scripts\/docker-pid1-prewarm\.sh stop 0/);
  assert.ok(order("Upload digest") < order("Stop background base-layer pre-warm if still running"));
});

test("docker-pid1-prewarm.sh builds tiny --target base image in background, reuses it on ensure, and stops cleanly", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "docker-pid1-prewarm-"));
  try {
    const bin = path.join(tmp, "bin");
    const calls = path.join(tmp, "calls.log");
    const pidFile = path.join(tmp, "prewarm.pid");
    const logFile = path.join(tmp, "prewarm.log");
    const imageState = path.join(tmp, "probe-platform.txt");
    spawnSync("mkdir", ["-p", bin]);

    writeExecutable(path.join(bin, "docker"), `#!/usr/bin/env bash
echo "docker $*" >> "${calls}"
if [ "$1" = "buildx" ] && [ "$2" = "build" ]; then
  sleep 0.15
  printf 'linux/amd64\n' > "${imageState}"
  exit 0
fi
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  if [ -f "${imageState}" ]; then
    cat "${imageState}"
    exit 0
  fi
  exit 1
fi
exit 1
`);

    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      IMAGE_NAME: "ghcr.io/paperclipai/paperclip",
      CACHE_REF: "ghcr.io/paperclipai/paperclip:buildcache-amd64",
      PLATFORM: "linux/amd64",
      PROBE_IMAGE: "paperclip-pid1-probe:amd64",
      PID_FILE: pidFile,
      LOG_FILE: logFile,
    };

    const started = spawnSync("bash", [scriptPath, "start"], { env, encoding: "utf8" });
    assert.equal(started.status, 0, started.stderr);
    assert.match(started.stdout, /Pre-warming linux\/amd64 PID 1 base probe image \(paperclip-pid1-probe:amd64\) in background/);
    assert.ok(existsSync(pidFile), "pidfile must be written when background prewarm starts");

    const stopped = spawnSync("bash", [scriptPath, "stop", "5"], { env, encoding: "utf8" });
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.equal(existsSync(pidFile), false, "pidfile must be removed on stop");

    // `ensure` sees the pre-warmed linux/amd64 image and does not invoke buildx again.
    const ensured = spawnSync("bash", [scriptPath, "ensure", "paperclip-pid1-probe:amd64"], { env, encoding: "utf8" });
    assert.equal(ensured.status, 0, ensured.stderr);
    assert.match(ensured.stdout, /Using pre-warmed PID 1 base probe image paperclip-pid1-probe:amd64/);

    const recorded = readFileSync(calls, "utf8").trim().split("\n");
    assert.equal(recorded.filter((line) => line.includes("buildx build")).length, 1);
    assert.match(
      recorded[0],
      /^docker buildx build --quiet --platform linux\/amd64 --target base --cache-from type=registry,ref=ghcr\.io\/paperclipai\/paperclip:buildcache-amd64 --load --tag paperclip-pid1-probe:amd64 \.$/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("docker-pid1-prewarm.sh ensure builds --target base on cache miss and never kills non-docker PIDs on stop", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "docker-pid1-prewarm-ensure-"));
  try {
    const bin = path.join(tmp, "bin");
    const calls = path.join(tmp, "calls.log");
    const pidFile = path.join(tmp, "prewarm.pid");
    spawnSync("mkdir", ["-p", bin]);

    writeExecutable(path.join(bin, "docker"), `#!/usr/bin/env bash
echo "docker $*" >> "${calls}"
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  exit 1
fi
if [ "$1" = "buildx" ] && [ "$2" = "build" ]; then
  exit 0
fi
exit 1
`);

    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      PLATFORM: "linux/arm64",
      PID_FILE: pidFile,
    };

    const ensured = spawnSync("bash", [scriptPath, "ensure"], { env, encoding: "utf8" });
    assert.equal(ensured.status, 0, ensured.stderr);
    assert.match(ensured.stdout, /Building local PID 1 base probe image paperclip-pid1-probe:linux-arm64 \(linux\/arm64\)/);
    assert.match(
      readFileSync(calls, "utf8"),
      /docker buildx build --quiet --platform linux\/arm64 --target base --load --tag paperclip-pid1-probe:linux-arm64 \./,
    );

    // Writing our own node PID into pidFile must NOT kill this process.
    writeFileSync(pidFile, `${process.pid}\n`, "utf8");
    const stopped = spawnSync("bash", [scriptPath, "stop", "0"], { env, encoding: "utf8" });
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.equal(existsSync(pidFile), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("docker-pid1-prewarm.sh terminates a still-running docker buildx pre-warm when stop wait expires", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "docker-pid1-prewarm-kill-"));
  try {
    const bin = path.join(tmp, "bin");
    const pidFile = path.join(tmp, "prewarm.pid");
    const logFile = path.join(tmp, "prewarm.log");
    spawnSync("mkdir", ["-p", bin]);

    writeExecutable(path.join(bin, "docker"), `#!/usr/bin/env bash
if [ "$1" = "buildx" ] && [ "$2" = "build" ]; then
  trap 'exit 0' TERM
  sleep 30 &
  wait $!
fi
exit 1
`);

    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      IMAGE_NAME: "ghcr.io/paperclipai/paperclip",
      PLATFORM: "linux/amd64",
      PID_FILE: pidFile,
      LOG_FILE: logFile,
    };

    const started = spawnSync("bash", [scriptPath, "start"], { env, encoding: "utf8" });
    assert.equal(started.status, 0, started.stderr);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isSafeInteger(pid) && pid > 1);
    try {
      const stopped = spawnSync("bash", [scriptPath, "stop", "0"], { env, encoding: "utf8" });
      assert.equal(stopped.status, 0, stopped.stderr);
      assert.match(stopped.stdout, /Stopping still-running base-layer pre-warm/);
      assert.equal(existsSync(pidFile), false);
      let alive = true;
      for (let i = 0; i < 20; i++) {
        try { process.kill(pid, 0); } catch { alive = false; break; }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
      assert.equal(alive, false, "stop must terminate the background docker buildx process");
    } finally {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
