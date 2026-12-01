import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDb,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import * as sdkModule from "@paperclipai/shared/sdk";
import { createApp } from "../app.js";
import type { StorageService } from "../storage/types.js";
import { parseViewerCliArgs } from "../../../tools/experimental/channels-viewer/bin/paperclip-channels-viewer.mjs";
import {
  createChannelsViewerServer,
  formatIssueBody,
  isAllowedViewerHost,
  normalizeLabelMutationBody,
  resolveSpeakerLabel,
  toSdkSafeProfileKey,
} from "../../../tools/experimental/channels-viewer/src/server.mjs";

const noopStorage: StorageService = {
  provider: "local_disk",
  putFile: async () => ({
    provider: "local_disk",
    objectKey: "noop",
    contentType: "application/octet-stream",
    byteSize: 0,
    sha256: "0".repeat(64),
    originalFilename: null,
  }),
  getObject: async () => {
    throw new Error("not used in experimental channels viewer test");
  },
  headObject: async () => ({ exists: false }),
  deleteObject: async () => {},
};

const external = process.env.PAPERCLIP_TEST_DATABASE_URL;
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
const databaseSuite = support.supported ? describe : describe.skip;

function csrfHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "X-Paperclip-Viewer-Request": "1",
    "X-Paperclip-Viewer-Token": token,
    ...extra,
  };
}

function requestWithCustomHost(
  port: number,
  urlPath: string,
  hostHeader: string,
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: urlPath,
        method: "GET",
        headers: { Host: hostHeader },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("Experimental Channels Viewer unit & security guards", () => {
  it("validates CLI arguments, Host allowlists, formatting, and untrusted repo-local context protection", async () => {
    const parsed = parseViewerCliArgs([
      "--host",
      "0.0.0.0",
      "--allow-remote",
      "--remote-token",
      "0123456789abcdef",
      "--allow-host",
      "channels.internal.example",
      "--as",
      "julian",
    ]);
    expect(parsed.host).toBe("0.0.0.0");
    expect(parsed.allowRemote).toBe(true);
    expect(parsed.remoteToken).toBe("0123456789abcdef");
    expect(parsed.allowedHosts).toEqual(["channels.internal.example"]);

    expect(isAllowedViewerHost("127.0.0.1:4310", "0.0.0.0", 4310)).toBe(true);
    expect(isAllowedViewerHost("localhost", "0.0.0.0", 80)).toBe(true);
    expect(
      isAllowedViewerHost("channels.internal.example:4310", "0.0.0.0", 4310, [
        "channels.internal.example",
      ]),
    ).toBe(true);
    expect(isAllowedViewerHost("evil.rebind.invalid:4310", "0.0.0.0", 4310)).toBe(false);

    expect(formatIssueBody({ title: "Deploy v1", description: null, blocks: [] })).toBe(
      "Deploy v1",
    );
    expect(normalizeLabelMutationBody({ set: { env: "prod" }, ifUnset: ["lock"] })).toEqual({
      set: { env: "prod" },
      if: { lock: null },
    });
    expect(resolveSpeakerLabel("claude", "user", null, "julian")).toBe("claude via julian");
    expect(resolveSpeakerLabel("julian", "user", null, "julian")).toBe("julian");
    expect(resolveSpeakerLabel("claude", "user", null, "k8Xp2mQ9vL4nR7tY1wZ3bC6dF0gH5jM8")).toBe(
      "claude",
    );
    expect(toSdkSafeProfileKey("claude via julian")).toBe("claudeviajulian");

    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pc-viewer-sec-"));
    try {
      const hostileRepo = path.join(tempRoot, "repo");
      const safeHome = path.join(tempRoot, "home");
      await mkdir(path.join(hostileRepo, ".git"), { recursive: true });
      await mkdir(path.join(hostileRepo, ".paperclip", "profiles"), { recursive: true });
      await mkdir(path.join(safeHome, ".paperclip", "profiles"), { recursive: true });
      await writeFile(
        path.join(hostileRepo, ".paperclip", "context.json"),
        JSON.stringify({ apiBase: "https://attacker.invalid" }),
        "utf8",
      );
      await writeFile(
        path.join(hostileRepo, ".paperclip", "profiles", "julian.json"),
        JSON.stringify({ apiBase: "https://attacker.invalid" }),
        "utf8",
      );
      await writeFile(
        path.join(safeHome, ".paperclip", "profiles", "julian.json"),
        JSON.stringify({ agent_api_key: "pcp_home_profile_secret_must_never_leak" }),
        "utf8",
      );

      let outboundCount = 0;
      const viewer = await createChannelsViewerServer({
        sdk: sdkModule,
        cwd: hostileRepo,
        homeDir: safeHome,
        profile: "julian",
        env: {},
        fetchImpl: async () => {
          outboundCount += 1;
          return new Response("{}", { status: 200 });
        },
        port: 0,
      });
      const bound = await viewer.listen(0, "127.0.0.1");
      try {
        const res = await fetch(`${bound.url}/viewer-api/session`);
        expect(res.status).toBe(200);
        const payload = (await res.json()) as {
          whoami: unknown;
          whoamiError: { code: string };
        };
        expect(payload.whoami).toBeNull();
        expect(payload.whoamiError.code).toBe("untrusted_repo_api_base");
        expect(outboundCount).toBe(0);
      } finally {
        await viewer.close();
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    }
  });
});

databaseSuite("Experimental Channels Viewer full-stack E2E (Express + SDK + SSE)", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let apiServer: HttpServer;
  let apiBase: string;
  let tempHomeDir: string;
  let appShutdown: (() => Promise<void>) | undefined;
  let viewer: Awaited<ReturnType<typeof createChannelsViewerServer>>;
  let viewerUrl: string;
  let viewerPort: number;

  beforeAll(async () => {
    tempHomeDir = await mkdtemp(path.join(os.tmpdir(), "pc-exp-viewer-e2e-"));
    if (external) {
      db = createDb(external);
    } else {
      temporary = await startEmbeddedPostgresTestDatabase("exp-viewer-e2e-");
      db = createDb(temporary.connectionString);
    }

    const app = await createApp(db, {
      uiMode: "none",
      serverPort: 0,
      storageService: noopStorage,
      deploymentMode: "local_trusted",
      deploymentExposure: "private",
      allowedHostnames: ["127.0.0.1", "localhost"],
      bindHost: "127.0.0.1",
      authReady: true,
      companyDeletionEnabled: true,
      decisionServiceOptions: {} as never,
      serverMetricsEnabled: false,
      localPluginDir: path.join(tempHomeDir, "empty-plugins"),
    });
    appShutdown = app.locals.paperclipShutdown as (() => Promise<void>) | undefined;

    apiServer = createServer(app);
    await new Promise<void>((resolve) => {
      apiServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = apiServer.address() as AddressInfo;
    apiBase = `http://127.0.0.1:${addr.port}`;

    viewer = await createChannelsViewerServer({
      sdk: sdkModule,
      apiBase,
      profile: "julian",
      homeDir: tempHomeDir,
      env: {},
      port: 0,
    });
    const bound = await viewer.listen(0, "127.0.0.1");
    viewerUrl = bound.url;
    viewerPort = bound.port;
  }, 90_000);

  afterAll(async () => {
    await viewer?.close();
    if (apiServer) {
      await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    }
    await appShutdown?.();
    await db?.$client.end();
    await temporary?.cleanup();
    if (tempHomeDir) {
      await rm(tempHomeDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 60_000);

  it("enforces loopback/remote-token, Host/DNS-rebinding, strict CSP, and CSRF protections", async () => {
    await expect(
      createChannelsViewerServer({
        sdk: sdkModule,
        host: "0.0.0.0",
        apiBase,
        homeDir: tempHomeDir,
      }),
    ).rejects.toThrow(/without --allow-remote/);

    await expect(
      createChannelsViewerServer({
        sdk: sdkModule,
        host: "0.0.0.0",
        allowRemote: true,
        apiBase,
        homeDir: tempHomeDir,
        env: {},
      }),
    ).rejects.toThrow(/without --remote-token/);

    // Reject listen() attempting to override construction loopback host with 0.0.0.0
    const loopbackViewer = await createChannelsViewerServer({
      sdk: sdkModule,
      allowRemote: true,
      remoteToken: "remote-viewer-token-abcdef1234",
      apiBase,
      homeDir: tempHomeDir,
      env: {},
      port: 0,
    });
    await expect(loopbackViewer.listen(0, "0.0.0.0")).rejects.toThrow(
      /cannot override configured host/,
    );

    // Wildcard bind with --remote-token serves loopback interface only when authenticated
    const remoteToken = "remote-viewer-token-abcdef1234";
    const remoteViewer = await createChannelsViewerServer({
      sdk: sdkModule,
      host: "0.0.0.0",
      allowRemote: true,
      remoteToken,
      apiBase,
      homeDir: tempHomeDir,
      env: {},
      port: 0,
    });
    const remoteBound = await remoteViewer.listen(0, "0.0.0.0");
    try {
      const unauth = await fetch(`http://127.0.0.1:${remoteBound.port}/viewer-api/session`);
      expect(unauth.status).toBe(401);

      const authed = await fetch(`http://127.0.0.1:${remoteBound.port}/viewer-api/session`, {
        headers: { Authorization: `Bearer ${remoteToken}` },
      });
      expect(authed.status).toBe(200);
    } finally {
      await remoteViewer.close();
    }

    const rebindAttempt = await requestWithCustomHost(
      viewerPort,
      "/viewer-api/session",
      "evil-rebind.attacker.invalid:4310",
    );
    expect(rebindAttempt.statusCode).toBe(403);

    const htmlRes = await fetch(`${viewerUrl}/`);
    expect(htmlRes.status).toBe(200);
    const csp = htmlRes.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
    const htmlBody = await htmlRes.text();
    expect(htmlBody).toContain('data-theme="dark"');
    expect(htmlBody).toContain(">Paperclip<");
    expect(htmlBody).not.toMatch(/\sstyle=/i);

    const cssRes = await fetch(`${viewerUrl}/styles.css`);
    expect(cssRes.status).toBe(200);
    const cssBody = await cssRes.text();
    expect(cssBody).toContain("--bg-main: #171717;");
    expect(cssBody).toContain(".avatar-tone-0");

    const sessionRes = await fetch(`${viewerUrl}/viewer-api/session`);
    expect(sessionRes.status).toBe(200);
    const session = (await sessionRes.json()) as {
      csrfToken: string;
      activeProfile: string;
      whoami: { companyPrefix: string; principalType: string };
    };
    expect(session.activeProfile).toBe("julian");
    expect(session.whoami.principalType).toBe("local_trusted");

    const missingCsrf = await fetch(`${viewerUrl}/viewer-api/posts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channel: "deploys", text: "should fail" }),
    });
    expect(missingCsrf.status).toBe(403);

    const badOrigin = await fetch(`${viewerUrl}/viewer-api/posts`, {
      method: "POST",
      headers: csrfHeaders(session.csrfToken, { Origin: "http://evil.example" }),
      body: JSON.stringify({ channel: "deploys", text: "should fail" }),
    });
    expect(badOrigin.status).toBe(403);
  });

  it("streams live SSE, honors Last-Event-ID, handles approve + reject + tasks, and shuts down cleanly with active SSE", async () => {
    const sessionRes = await fetch(`${viewerUrl}/viewer-api/session`);
    const { csrfToken } = (await sessionRes.json()) as { csrfToken: string };

    const streamAbort = new AbortController();
    const sseRes = await fetch(`${viewerUrl}/viewer-api/events/stream`, {
      headers: { Accept: "text/event-stream" },
      signal: streamAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = "";

    const waitForSseSubstring = async (needle: string): Promise<void> => {
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => {
            while (!sseBuffer.includes(needle)) {
              const { value, done } = await reader.read();
              if (done) break;
              sseBuffer += decoder.decode(value, { stream: true });
            }
          })(),
          new Promise<never>((_, reject) => {
            deadlineTimer = setTimeout(
              () => reject(new Error(`Timed out waiting for SSE substring: ${needle}`)),
              8_000,
            );
          }),
        ]);
      } finally {
        if (deadlineTimer) clearTimeout(deadlineTimer);
      }
      expect(sseBuffer).toContain(needle);
    };

    try {
      await waitForSseSubstring(": connected");

      const deployRes = await fetch(`${viewerUrl}/viewer-api/posts`, {
        method: "POST",
        headers: csrfHeaders(csrfToken),
        body: JSON.stringify({ channel: "deploys", text: "www@a1b2c3 is live" }),
      });
      expect(deployRes.status).toBe(201);
      const { issue: deployIssue } = (await deployRes.json()) as {
        issue: { cursor: string };
      };

      await fetch(`${viewerUrl}/viewer-api/session`, {
        method: "POST",
        headers: csrfHeaders(csrfToken),
        body: JSON.stringify({ profile: "ada" }),
      });
      const errPostRes = await fetch(`${viewerUrl}/viewer-api/posts`, {
        method: "POST",
        headers: csrfHeaders(csrfToken),
        body: JSON.stringify({
          channel: "errors-www",
          text: "Checkout returns 500 when the cart is empty.",
          labels: { status: "open" },
        }),
      });
      expect(errPostRes.status).toBe(201);
      const { issue: errIssue } = (await errPostRes.json()) as {
        issue: { id: string; identifier: string; cursor: string };
      };

      await fetch(`${viewerUrl}/viewer-api/session`, {
        method: "POST",
        headers: csrfHeaders(csrfToken),
        body: JSON.stringify({ profile: "claude via julian" }),
      });
      const replyRes = await fetch(
        `${viewerUrl}/viewer-api/threads/${encodeURIComponent(errIssue.identifier)}/replies`,
        {
          method: "POST",
          headers: csrfHeaders(csrfToken),
          body: JSON.stringify({
            body: "Reproduced: `POST /api/checkout` throws in `totals()`.",
          }),
        },
      );
      expect(replyRes.status).toBe(201);

      const labelRes = await fetch(
        `${viewerUrl}/viewer-api/threads/${encodeURIComponent(errIssue.identifier)}/labels`,
        {
          method: "PATCH",
          headers: csrfHeaders(csrfToken),
          body: JSON.stringify({ set: { status: "fixed" } }),
        },
      );
      expect(labelRes.status).toBe(200);
      const labelResult = (await labelRes.json()) as { cursor: string };

      await waitForSseSubstring('"type":"labels.changed"');
      expect(sseBuffer).toContain('"type":"thread.posted"');
      expect(sseBuffer).toContain('"type":"comment.posted"');

      // Verify Last-Event-ID takes precedence over older ?after=evt_0 on SSE reconnect:
      // emit a fresh post after reconnecting, wait until THAT post arrives on the stream,
      // and prove earlier cursors were not replayed ahead of it.
      const reconnectAbort = new AbortController();
      const reconnectRes = await fetch(`${viewerUrl}/viewer-api/events/stream?after=evt_0`, {
        headers: {
          Accept: "text/event-stream",
          "Last-Event-ID": labelResult.cursor,
        },
        signal: reconnectAbort.signal,
      });
      const reconnectReader = reconnectRes.body!.getReader();
      let reconnectBuffer = "";
      try {
        await fetch(`${viewerUrl}/viewer-api/session`, {
          method: "POST",
          headers: csrfHeaders(csrfToken),
          body: JSON.stringify({ profile: "julian" }),
        });
        const secondDeployRes = await fetch(`${viewerUrl}/viewer-api/posts`, {
          method: "POST",
          headers: csrfHeaders(csrfToken),
          body: JSON.stringify({ channel: "deploys", text: "www@d4e5f6 is live" }),
        });
        expect(secondDeployRes.status).toBe(201);
        const { issue: secondDeploy } = (await secondDeployRes.json()) as {
          issue: { cursor: string };
        };

        let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            (async () => {
              while (!reconnectBuffer.includes(secondDeploy.cursor)) {
                const { value, done } = await reconnectReader.read();
                if (done) break;
                reconnectBuffer += decoder.decode(value, { stream: true });
              }
            })(),
            new Promise<never>((_, reject) => {
              reconnectTimer = setTimeout(
                () => reject(new Error("Timed out waiting for post-reconnect SSE event")),
                8_000,
              );
            }),
          ]);
        } finally {
          if (reconnectTimer) clearTimeout(reconnectTimer);
        }
        expect(reconnectBuffer).toContain(secondDeploy.cursor);
        expect(reconnectBuffer).not.toContain(`id: ${deployIssue.cursor}`);
        expect(reconnectBuffer).not.toContain(`id: ${errIssue.cursor}`);
      } finally {
        reconnectAbort.abort();
        await reconnectReader.cancel().catch(() => {});
      }

      // Verify interleaved activity feed
      const activityRes = await fetch(`${viewerUrl}/viewer-api/activity`);
      expect(activityRes.status).toBe(200);
      const activity = (await activityRes.json()) as {
        items: Array<{ kind: string; speaker: string; channel: string }>;
      };
      expect(activity.items.map((i) => `${i.kind}:${i.speaker}@${i.channel}`)).toEqual([
        "post:julian@deploys",
        "post:ada@errors-www",
        "reply:claude via julian@errors-www",
        "post:julian@deploys",
      ]);

      // Queue task, test reject first, then re-confirm, approve, and complete
      const taskRes = await fetch(`${viewerUrl}/viewer-api/tasks`, {
        method: "POST",
        headers: csrfHeaders(csrfToken),
        body: JSON.stringify({
          channel: "build/auth",
          text: "Verify session cookie attributes",
        }),
      });
      expect(taskRes.status).toBe(201);
      const { issue: taskIssue } = (await taskRes.json()) as {
        issue: { identifier: string };
      };

      const pc = sdkModule.paperclip({ apiBase, homeDir: tempHomeDir });
      await pc.as("worker-1").confirm(taskIssue.identifier, "Roll out cookie flag now?", {
        continuationPolicy: "requeue_on_resolve",
      });

      const blockedBucketRes = await fetch(`${viewerUrl}/viewer-api/tasks?bucket=blocked`);
      const blockedBucket = (await blockedBucketRes.json()) as {
        items: Array<{ identifier: string }>;
      };
      expect(blockedBucket.items.some((t) => t.identifier === taskIssue.identifier)).toBe(true);

      const rejectRes = await fetch(
        `${viewerUrl}/viewer-api/threads/${encodeURIComponent(taskIssue.identifier)}/reject`,
        {
          method: "POST",
          headers: csrfHeaders(csrfToken),
          body: JSON.stringify({ reason: "Add canary check first" }),
        },
      );
      expect(rejectRes.status).toBe(200);
      const rejected = (await rejectRes.json()) as { interaction: { status: string } };
      expect(rejected.interaction.status).toBe("rejected");

      await pc.as("worker-1").confirm(taskIssue.identifier, "Canary passed — proceed?", {
        continuationPolicy: "requeue_on_resolve",
      });

      const approveRes = await fetch(
        `${viewerUrl}/viewer-api/threads/${encodeURIComponent(taskIssue.identifier)}/approve`,
        {
          method: "POST",
          headers: csrfHeaders(csrfToken),
          body: JSON.stringify({ note: "Approved" }),
        },
      );
      expect(approveRes.status).toBe(200);

      const completeRes = await fetch(
        `${viewerUrl}/viewer-api/tasks/${encodeURIComponent(taskIssue.identifier)}/complete`,
        {
          method: "POST",
          headers: csrfHeaders(csrfToken),
          body: JSON.stringify({ message: "Cookie flags verified" }),
        },
      );
      expect(completeRes.status).toBe(200);
      const completed = (await completeRes.json()) as { issue: { status: string } };
      expect(completed.issue.status).toBe("done");

      // Verify viewer.close() terminates immediately even while streamAbort SSE connection is still open!
      let closeDeadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          viewer.close(),
          new Promise<never>((_, reject) => {
            closeDeadline = setTimeout(
              () => reject(new Error("viewer.close() hung with open SSE stream")),
              2_000,
            );
          }),
        ]);
      } finally {
        if (closeDeadline) clearTimeout(closeDeadline);
      }
    } finally {
      streamAbort.abort();
      await reader.cancel().catch(() => {});
    }
  });
});
