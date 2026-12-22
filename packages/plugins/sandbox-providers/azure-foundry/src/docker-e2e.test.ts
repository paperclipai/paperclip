import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import plugin from "./plugin.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTAINER_DIR = path.resolve(__dirname, "..", "container");

const RUN_DOCKER_E2E = process.env.PAPERCLIP_FOUNDRY_DOCKER_E2E === "1";

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function getMappedPort(containerName: string): number {
  const mapping = docker(["port", containerName, "8088/tcp"]);
  const match = /:(\d+)$/.exec(mapping.split(/\r?\n/)[0] ?? "");
  if (!match) throw new Error(`Unable to parse mapped port from: ${mapping}`);
  return Number.parseInt(match[1]!, 10);
}

async function waitForReadiness(baseUrl: string, timeoutMs = 15_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const t0 = performance.now();
    try {
      const resp = await fetch(`${baseUrl}/readiness`);
      if (resp.ok) {
        return performance.now() - t0;
      }
    } catch {
      // Container still binding port.
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Container readiness timed out at ${baseUrl}/readiness`);
}

describe.skipIf(!RUN_DOCKER_E2E)("Real Docker :8088 Container E2E (rootfs reset + >30d async Blob hydration)", () => {
  const runTag = randomUUID().slice(0, 8);
  const imageTag = `paperclip-foundry-runner:e2e-${runTag}`;
  const persistentVolume = `pc-foundry-home-persist-${runTag}`;
  const emptyEvictedVolume = `pc-foundry-home-evicted-${runTag}`;
  const containersToClean: string[] = [];

  // Real local mock Azure Blob Storage HTTP server reachable from Docker containers via host.docker.internal.
  const blobStore = new Map<string, { body: Buffer; contentType: string }>();
  let blobServer: http.Server;
  let blobPort = 0;

  beforeAll(async () => {
    blobServer = http.createServer((req, res) => {
      const key = (req.url ?? "/").split("?")[0]!.replace(/^\/+/, "");
      if (req.method === "PUT") {
        if (req.headers["x-ms-blob-type"] !== "BlockBlob") {
          res.writeHead(400);
          res.end("missing x-ms-blob-type: BlockBlob");
          return;
        }
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          blobStore.set(key, {
            body: Buffer.concat(chunks),
            contentType: String(req.headers["content-type"] ?? "application/octet-stream"),
          });
          res.writeHead(201);
          res.end();
        });
        return;
      }
      if (req.method === "GET") {
        const entry = blobStore.get(key);
        if (!entry) {
          res.writeHead(404);
          res.end("Not Found");
          return;
        }
        res.writeHead(200, { "Content-Type": entry.contentType });
        res.end(entry.body);
        return;
      }
      res.writeHead(405);
      res.end();
    });

    await new Promise<void>((resolve) => {
      blobServer.listen(0, "0.0.0.0", () => resolve());
    });
    blobPort = (blobServer.address() as AddressInfo).port;

    // Build the real :8088 container image from container/Dockerfile!
    execFileSync(
      "docker",
      [
        "build",
        "--build-arg",
        "INSTALL_AGENT_CLIS=0",
        "-t",
        imageTag,
        CONTAINER_DIR,
      ],
      { stdio: "inherit" },
    );

    docker(["volume", "create", persistentVolume]);
    docker(["volume", "create", emptyEvictedVolume]);
  }, 180_000);

  afterAll(async () => {
    for (const name of containersToClean) {
      try {
        docker(["rm", "-f", name]);
      } catch {
        // Already removed.
      }
    }
    for (const vol of [persistentVolume, emptyEvictedVolume]) {
      try {
        docker(["volume", "rm", "-f", vol]);
      } catch {
        // Ignore cleanup errors.
      }
    }
    try {
      docker(["rmi", "-f", imageTag]);
    } catch {
      // Ignore image cleanup errors.
    }
    await new Promise<void>((resolve) => blobServer?.close(() => resolve()));
  });

  function startContainer(name: string, volumeName: string, secret: string): string {
    containersToClean.push(name);
    docker([
      "run",
      "-d",
      "--name",
      name,
      "-p",
      "127.0.0.1::8088",
      "--add-host",
      "host.docker.internal:host-gateway",
      "-e",
      `PAPERCLIP_LAUNCHER_SECRET=${secret}`,
      "-v",
      `${volumeName}:/home/session`,
      imageTag,
    ]);
    const port = getMappedPort(name);
    return `http://127.0.0.1:${port}`;
  }

  it("proves <50ms readiness, npm -g persistence across rootfs reset, <15ms async Blob snapshot, and >30d cold-boot recovery", async () => {
    const launcherSecret = `docker-e2e-secret-${runTag}`;
    const sessionId = `pc-agent-docker-${runTag}`;
    const blobUrlFromContainer = `http://host.docker.internal:${blobPort}/paperclip-home-snapshots`;

    // =========================================================================
    // CONTAINER 1: Boot, measure <50ms readiness, npm i -g into $HOME/.npm-global
    // =========================================================================
    const c1Name = `pc-foundry-c1-${runTag}`;
    const c1Base = startContainer(c1Name, persistentVolume, launcherSecret);
    await waitForReadiness(c1Base);

    // Measure warm /readiness latency (<50ms target).
    const readinessStart = performance.now();
    const readyResp = await fetch(`${c1Base}/readiness`);
    const readinessMs = performance.now() - readinessStart;
    expect(readyResp.status).toBe(200);
    expect(readinessMs).toBeLessThan(50);
    const readyJson = (await readyResp.json()) as { status: string; mode: string; protocolVersion: number };
    expect(readyJson).toMatchObject({
      status: "ready",
      mode: "paperclip-foundry-runner",
      protocolVersion: 1,
    });

    const c1Config = {
      mode: "computer",
      projectEndpoint: `${c1Base}/api/projects/local-e2e`,
      hostedAgentName: "paperclip-foundry-runner",
      authMode: "launcher_token",
      launcherSecret,
      blobSnapshotEnabled: true,
      blobContainerUrl: blobUrlFromContainer,
      stopSessionOnTurnEnd: false,
      allowLoopbackHttpForTest: true,
    };

    const lease1 = await plugin.definition.onEnvironmentAcquireLease!({
      driverKey: "azure-foundry",
      companyId: "comp-e2e",
      environmentId: "env-e2e",
      runId: "run-1",
      agentId: `docker-${runTag}`,
      config: c1Config,
    });
    expect(lease1.providerLeaseId).toBe(sessionId);
    expect(lease1.metadata?.homeDir).toBe("/home/session");

    // Create an npm CLI package locally in workspace and install it globally via `npm install -g`
    // (redirected by NPM_CONFIG_PREFIX=/home/session/.npm-global into $HOME!) plus an ephemeral rootfs marker.
    const installRes = await plugin.definition.onEnvironmentExecute!({
      driverKey: "azure-foundry",
      companyId: "comp-e2e",
      environmentId: "env-e2e",
      config: c1Config,
      lease: lease1,
      command: "/bin/sh",
      args: [
        "-c",
        [
          "set -eu",
          "echo 'ephemeral-rootfs' > /tmp/rootfs-marker.txt",
          "mkdir -p \"$HOME/workspaces/demo\" \"$HOME/workspaces/pkg/bin\"",
          "echo 'project-state-42' > \"$HOME/workspaces/demo/app.txt\"",
          "cat <<'EOF' > \"$HOME/workspaces/pkg/package.json\"",
          "{\"name\":\"foundry-demo-cli\",\"version\":\"1.0.0\",\"bin\":{\"foundry-demo\":\"./bin/cli.js\"}}",
          "EOF",
          "cat <<'EOF' > \"$HOME/workspaces/pkg/bin/cli.js\"",
          "#!/usr/bin/env node",
          "console.log('foundry-demo-cli:ok:' + process.env.NPM_CONFIG_PREFIX);",
          "EOF",
          "chmod +x \"$HOME/workspaces/pkg/bin/cli.js\"",
          "npm install -g \"$HOME/workspaces/pkg\" --no-audit --no-fund",
          "which foundry-demo",
          "foundry-demo",
        ].join("\n"),
      ],
    });
    expect(installRes.exitCode, installRes.stderr).toBe(0);
    expect(installRes.stdout).toContain("/home/session/.npm-global/bin/foundry-demo");
    expect(installRes.stdout).toContain("foundry-demo-cli:ok:/home/session/.npm-global");

    // Trigger turn release -> async Blob snapshot MUST return in <15ms BEFORE tar/zstd finishes!
    const releaseStart = performance.now();
    await plugin.definition.onEnvironmentReleaseLease!({
      driverKey: "azure-foundry",
      companyId: "comp-e2e",
      environmentId: "env-e2e",
      providerLeaseId: sessionId,
      config: c1Config,
    });
    const releaseMs = performance.now() - releaseStart;
    expect(releaseMs).toBeLessThan(15);

    // Wait for background async Blob upload to finish in our local mock Blob server.
    const manifestBlobKey = `paperclip-home-snapshots/${sessionId}/manifest.json`;
    const deadline = Date.now() + 15_000;
    while (!blobStore.has(manifestBlobKey) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(blobStore.has(manifestBlobKey)).toBe(true);
    const savedManifest = JSON.parse(blobStore.get(manifestBlobKey)!.body.toString("utf8")) as {
      codec: string;
      archiveKey: string;
      sha256: string;
      bytes: number;
    };
    expect(savedManifest.codec).toBe("zstd");
    expect(blobStore.has(`paperclip-home-snapshots/${savedManifest.archiveKey}`)).toBe(true);

    // =========================================================================
    // CONTAINER 2: Destroy C1, start brand-new C2 mounting SAME /home/session
    // (Simulates Foundry 15-min idle scale-to-zero rootfs reset!)
    // =========================================================================
    docker(["rm", "-f", c1Name]);
    const c2Name = `pc-foundry-c2-${runTag}`;
    const c2Base = startContainer(c2Name, persistentVolume, launcherSecret);
    await waitForReadiness(c2Base);

    const c2Config = { ...c1Config, projectEndpoint: `${c2Base}/api/projects/local-e2e` };
    const rootfsResetRes = await plugin.definition.onEnvironmentExecute!({
      driverKey: "azure-foundry",
      companyId: "comp-e2e",
      environmentId: "env-e2e",
      config: c2Config,
      lease: lease1,
      command: "/bin/sh",
      args: [
        "-c",
        "test ! -f /tmp/rootfs-marker.txt && echo 'ROOTFS_RESET_CONFIRMED' && cat \"$HOME/workspaces/demo/app.txt\" && foundry-demo",
      ],
    });
    expect(rootfsResetRes.exitCode, rootfsResetRes.stderr).toBe(0);
    expect(rootfsResetRes.stdout).toContain("ROOTFS_RESET_CONFIRMED");
    expect(rootfsResetRes.stdout).toContain("project-state-42");
    expect(rootfsResetRes.stdout).toContain("foundry-demo-cli:ok:/home/session/.npm-global");

    // =========================================================================
    // CONTAINER 3: Destroy C2, start brand-new C3 with COMPLETELY EMPTY $HOME
    // (Simulates >30-day Foundry inactivity eviction + automatic Blob restore!)
    // =========================================================================
    docker(["rm", "-f", c2Name]);
    const c3Name = `pc-foundry-c3-${runTag}`;
    const c3Base = startContainer(c3Name, emptyEvictedVolume, launcherSecret);
    await waitForReadiness(c3Base);

    const c3Config = { ...c1Config, projectEndpoint: `${c3Base}/api/projects/local-e2e` };
    const hydratedRes = await plugin.definition.onEnvironmentExecute!({
      driverKey: "azure-foundry",
      companyId: "comp-e2e",
      environmentId: "env-e2e",
      config: c3Config,
      lease: lease1,
      command: "/bin/sh",
      args: [
        "-c",
        "cat \"$HOME/workspaces/demo/app.txt\" && foundry-demo",
      ],
    });
    expect(hydratedRes.exitCode, hydratedRes.stderr).toBe(0);
    expect(hydratedRes.stdout).toContain("project-state-42");
    expect(hydratedRes.stdout).toContain("foundry-demo-cli:ok:/home/session/.npm-global");
    expect((hydratedRes.metadata?.hydration as { source?: string })?.source).toBe("blob_restored");

    // Second warm turn on Container 3 MUST skip Blob hydration (0ms hot path!).
    const warmStart = performance.now();
    const warmRes = await plugin.definition.onEnvironmentExecute!({
      driverKey: "azure-foundry",
      companyId: "comp-e2e",
      environmentId: "env-e2e",
      config: c3Config,
      lease: lease1,
      command: "/bin/sh",
      args: ["-c", "echo warm-turn-ok"],
    });
    const warmMs = performance.now() - warmStart;
    expect(warmRes.exitCode).toBe(0);
    expect(warmRes.stdout.trim()).toBe("warm-turn-ok");
    expect((warmRes.metadata?.hydration as { source?: string })?.source).toBe("already_hydrated");
    expect(warmMs).toBeLessThan(100);

    console.log(
      `[Docker E2E Metrics] readiness=${readinessMs.toFixed(2)}ms | asyncSnapshotTrigger=${releaseMs.toFixed(2)}ms | blobArchive=${savedManifest.bytes}B (${savedManifest.codec}) | warmTurnExec=${warmMs.toFixed(2)}ms`,
    );
  }, 120_000);
});
