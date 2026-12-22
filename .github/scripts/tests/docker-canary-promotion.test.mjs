import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const workflow = readFileSync(new URL("../../workflows/docker.yml", import.meta.url), "utf8");
const job = workflow.split("  promote_canary_channel:\n")[1];
const script = job.split("        run: |\n")[1].split("\n").map(line => line.replace(/^ {10}/, "")).join("\n");
const sha = "a".repeat(40);

test("canary promotion waits for the standard manifest and keeps its serialized channel", () => {
  assert.match(job, /needs: \[reuse_canary_image, merge-and-push\]/);
  assert.match(job, /group: docker-canary-channel-promotion/);
  assert.match(job, /cancel-in-progress: false/);
});

for (const [name, commitPresent, imagePresent] of [
  ["promotes the current npm canary without a cloud image", true, true],
  ["waits when the standard image is missing", true, false],
  ["waits when the npm canary tag has not resolved", false, false],
]) {
  test(name, () => {
    const dir = mkdtempSync(path.join(tmpdir(), "standard-canary-promotion-"));
    const log = path.join(dir, "calls.jsonl");
    const fixture = `#!${process.execPath}
const fs = require("node:fs");
const command = require("node:path").basename(process.argv[1]);
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TEST_CALLS, JSON.stringify({ command, args }) + "\\n");
if (command === "curl") process.stdout.write(JSON.stringify({ canary: "2026.922.0-canary.1" }));
else if (command === "gh") { if (process.env.COMMIT_PRESENT !== "true") process.exit(1); process.stdout.write(process.env.TEST_SHA); }
else if (args.slice(0, 3).join(" ") === "buildx imagetools inspect") process.exit(process.env.IMAGE_PRESENT === "true" ? 0 : 1);
else if (args.slice(0, 3).join(" ") !== "buildx imagetools create") process.exit(99);
`;
    try {
      for (const command of ["curl", "gh", "docker"]) writeFileSync(path.join(dir, command), fixture, { mode: 0o755 });
      const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", script], {
        encoding: "utf8", env: {
          ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`,
          IMAGE: "ghcr.io/paperclipai/paperclip", GITHUB_REPOSITORY: "paperclipai/paperclip",
          TEST_CALLS: log, TEST_SHA: sha, COMMIT_PRESENT: String(commitPresent), IMAGE_PRESENT: String(imagePresent),
        },
      });
      assert.equal(result.status, 0, result.stderr);
      const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
      assert.ok(calls.find(call => call.command === "gh").args.some(arg => arg.includes("canary%2Fv2026.922.0-canary.1")));
      const docker = calls.filter(call => call.command === "docker").map(call => call.args);
      assert.deepEqual(docker, [
        ...(commitPresent ? [["buildx", "imagetools", "inspect", "ghcr.io/paperclipai/paperclip:sha-aaaaaaa"]] : []),
        ...(commitPresent && imagePresent ? [["buildx", "imagetools", "create", "-t", "ghcr.io/paperclipai/paperclip:canary", "ghcr.io/paperclipai/paperclip:sha-aaaaaaa"]] : []),
      ]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test("master push publishes only sha-<full> in merge-and-push and promotes deferred tags in promote_master_channel", () => {
  const mergeJob = workflow.split("  merge-and-push:\n")[1].split("  promote_master_channel:\n")[0];
  const pushStep = mergeJob.split("      - name: Create manifest list and push\n")[1].split("\n      - name:")[0];
  const pushScript = pushStep.split("        run: |\n")[1].split("\n").map(line => line.replace(/^ {10}/, "")).join("\n");

  const promoteJob = workflow.split("  promote_master_channel:\n")[1].split("  promote_canary_channel:\n")[0];
  const promoteStep = promoteJob.split("      - name: Promote verified master tags\n")[1];
  const promoteScript = promoteStep.split("        run: |\n")[1].split("\n").map(line => line.replace(/^ {10}/, "")).join("\n");

  const dir = mkdtempSync(path.join(tmpdir(), "master-sha-split-"));
  try {
    const binDir = path.join(dir, "bin");
    const digestsDir = path.join(dir, "digests");
    const callsLog = path.join(dir, "docker-calls.jsonl");
    const ghOut = path.join(dir, "github-output");
    spawnSync("mkdir", ["-p", binDir, digestsDir]);
    const legA = "1".repeat(64);
    const legB = "2".repeat(64);
    writeFileSync(path.join(digestsDir, legA), "");
    writeFileSync(path.join(digestsDir, legB), "");
    writeFileSync(path.join(binDir, "docker"), `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(process.env.TEST_CALLS, JSON.stringify(process.argv.slice(2)) + "\\n");
`, { mode: 0o755 });

    // 1. Canonical master push: merge-and-push publishes ONLY sha-<40-char>, defers sha-<7-char>
    writeFileSync(ghOut, "");
    writeFileSync(callsLog, "");
    const pushRes = spawnSync("bash", ["-e", "-o", "pipefail", "-c", pushScript], {
      cwd: digestsDir,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
        TEST_CALLS: callsLog,
        GITHUB_OUTPUT: ghOut,
        GITHUB_SHA: sha,
        CANONICAL_MASTER: "true",
        IMAGE: "ghcr.io/paperclipai/paperclip",
        DOCKER_METADATA_OUTPUT_JSON: JSON.stringify({
          tags: [
            `ghcr.io/paperclipai/paperclip:sha-${sha}`,
            `ghcr.io/paperclipai/paperclip:sha-${sha.slice(0, 7)}`,
          ],
        }),
      },
    });
    assert.equal(pushRes.status, 0, pushRes.stderr);
    assert.equal(readFileSync(ghOut, "utf8").trim(), `deferred_tags=["ghcr.io/paperclipai/paperclip:sha-aaaaaaa"]`);
    const earlyCalls = readFileSync(callsLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(earlyCalls, [[
      "buildx", "imagetools", "create",
      "-t", `ghcr.io/paperclipai/paperclip:sha-${sha}`,
      `ghcr.io/paperclipai/paperclip@sha256:${legA}`,
      `ghcr.io/paperclipai/paperclip@sha256:${legB}`,
    ]]);

    // 2. promote_master_channel promotes sha-<7-char> from the attested standard digest
    writeFileSync(callsLog, "");
    const standardDigest = `sha256:${"3".repeat(64)}`;
    const promoteRes = spawnSync("bash", ["-e", "-o", "pipefail", "-c", promoteScript], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
        TEST_CALLS: callsLog,
        IMAGE: "ghcr.io/paperclipai/paperclip",
        STANDARD_DIGEST: standardDigest,
        DEFERRED_TAGS: JSON.stringify(["ghcr.io/paperclipai/paperclip:sha-aaaaaaa"]),
      },
    });
    assert.equal(promoteRes.status, 0, promoteRes.stderr);
    const promoteCalls = readFileSync(callsLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(promoteCalls, [[
      "buildx", "imagetools", "create",
      "-t", "ghcr.io/paperclipai/paperclip:sha-aaaaaaa",
      `ghcr.io/paperclipai/paperclip@${standardDigest}`,
    ]]);

    // 3. Tag release (CANONICAL_MASTER=false): merge-and-push publishes all tags immediately
    writeFileSync(ghOut, "");
    writeFileSync(callsLog, "");
    const tagRes = spawnSync("bash", ["-e", "-o", "pipefail", "-c", pushScript], {
      cwd: digestsDir,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
        TEST_CALLS: callsLog,
        GITHUB_OUTPUT: ghOut,
        GITHUB_SHA: sha,
        CANONICAL_MASTER: "false",
        IMAGE: "ghcr.io/paperclipai/paperclip",
        DOCKER_METADATA_OUTPUT_JSON: JSON.stringify({
          tags: [
            "ghcr.io/paperclipai/paperclip:1.2.3",
            "ghcr.io/paperclipai/paperclip:latest",
            "ghcr.io/paperclipai/paperclip:sha-aaaaaaa",
          ],
        }),
      },
    });
    assert.equal(tagRes.status, 0, tagRes.stderr);
    assert.equal(readFileSync(ghOut, "utf8").trim(), "deferred_tags=[]");
    const tagCalls = readFileSync(callsLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(tagCalls, [[
      "buildx", "imagetools", "create",
      "-t", "ghcr.io/paperclipai/paperclip:1.2.3",
      "-t", "ghcr.io/paperclipai/paperclip:latest",
      "-t", "ghcr.io/paperclipai/paperclip:sha-aaaaaaa",
      `ghcr.io/paperclipai/paperclip@sha256:${legA}`,
      `ghcr.io/paperclipai/paperclip@sha256:${legB}`,
    ]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
