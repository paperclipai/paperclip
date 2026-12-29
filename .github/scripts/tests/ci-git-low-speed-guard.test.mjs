import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

const guardedWorkflows = [
  ".github/workflows/pr-trusted.yml",
  ".github/workflows/ci-routing.yml",
  ".github/workflows/cloud-readiness.yml",
  ".github/workflows/release-verify.yml",
  ".github/workflows/docker.yml",
  ".github/workflows/docker-merge-group.yml",
];

function parseTopLevelEnv(workflowText) {
  const lines = workflowText.split("\n");
  const envStart = lines.findIndex((line) => line === "env:");
  if (envStart < 0) return {};
  const vars = {};
  for (let i = envStart + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    if (!/^  [A-Za-z0-9_]+:/.test(line)) break;
    const match = /^  ([A-Za-z0-9_]+):\s*(.+?)\s*$/.exec(line);
    if (match) {
      vars[match[1]] = match[2].replace(/^["']|["']$/g, "");
    }
  }
  return vars;
}

test("high-fanout and post-merge CI workflows bound stalled git HTTP transfers", () => {
  for (const relPath of guardedWorkflows) {
    const source = readFileSync(path.join(repoRoot, relPath), "utf8");
    const env = parseTopLevelEnv(source);
    const limit = Number(env.GIT_HTTP_LOW_SPEED_LIMIT);
    const seconds = Number(env.GIT_HTTP_LOW_SPEED_TIME);
    assert.ok(
      Number.isInteger(limit) && limit >= 512 && limit <= 16_384,
      `${relPath} must set top-level GIT_HTTP_LOW_SPEED_LIMIT (got ${JSON.stringify(env.GIT_HTTP_LOW_SPEED_LIMIT)})`,
    );
    assert.ok(
      Number.isInteger(seconds) && seconds >= 15 && seconds <= 45,
      `${relPath} must set top-level GIT_HTTP_LOW_SPEED_TIME between 15s and 45s (got ${JSON.stringify(env.GIT_HTTP_LOW_SPEED_TIME)})`,
    );
  }
});

test("git fetch aborts a stalled HTTP stream when GIT_HTTP_LOW_SPEED_* are configured", async () => {
  const prTrustedEnv = parseTopLevelEnv(
    readFileSync(path.join(repoRoot, ".github/workflows/pr-trusted.yml"), "utf8"),
  );
  assert.ok(prTrustedEnv.GIT_HTTP_LOW_SPEED_LIMIT, "pr-trusted.yml must define GIT_HTTP_LOW_SPEED_LIMIT");

  const sockets = new Set();
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/x-git-upload-pack-advertisement" });
    // Intentionally never finish or write bytes to simulate a stalled TCP/HTTPS stream.
  });
  server.on("connection", (socket) => sockets.add(socket));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const checkoutDir = mkdtempSync(path.join(tmpdir(), "ci-git-low-speed-"));
  try {
    const init = spawnSync("git", ["init", "-q", checkoutDir], { encoding: "utf8" });
    assert.equal(init.status, 0, init.stderr);

    const startedAt = Date.now();
    const fetchResult = spawnSync(
      "git",
      ["-C", checkoutDir, "fetch", "--no-tags", "--depth=1", `http://127.0.0.1:${address.port}/paperclip.git`],
      {
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_HTTP_LOW_SPEED_LIMIT: prTrustedEnv.GIT_HTTP_LOW_SPEED_LIMIT,
          GIT_HTTP_LOW_SPEED_TIME: "2",
        },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    const elapsedMs = Date.now() - startedAt;
    assert.notEqual(fetchResult.status, 0, "stalled git fetch must exit non-zero so actions/checkout can retry");
    assert.equal(fetchResult.signal, null, "git itself must abort cleanly before process timeout");
    assert.ok(elapsedMs >= 1500 && elapsedMs < 8000, `expected abort in ~2s, got ${elapsedMs}ms`);
    assert.match(fetchResult.stderr, /Operation too slow|Less than \d+ bytes\/sec/i);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    rmSync(checkoutDir, { recursive: true, force: true });
  }
});
