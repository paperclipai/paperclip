import { mkdtemp, rm } from "node:fs/promises";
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
import { createChannelsViewerServer } from "../../../tools/experimental/channels-viewer/src/server.mjs";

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

  it("enforces loopback, Host/DNS-rebinding, CSP, and CSRF protections", async () => {
    await expect(
      createChannelsViewerServer({
        sdk: sdkModule,
        host: "0.0.0.0",
        apiBase,
        homeDir: tempHomeDir,
      }),
    ).rejects.toThrow(/without --allow-remote/);

    const rebindAttempt = await requestWithCustomHost(
      viewerPort,
      "/viewer-api/session",
      "evil-rebind.attacker.invalid:4310",
    );
    expect(rebindAttempt.statusCode).toBe(403);

    const htmlRes = await fetch(`${viewerUrl}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");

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

  it("streams live SSE board events and serves interleaved channel activity, labels, tasks, and approvals", async () => {
    const sessionRes = await fetch(`${viewerUrl}/viewer-api/session`);
    const { csrfToken } = (await sessionRes.json()) as { csrfToken: string };

    // Open a live SSE subscription against /viewer-api/events/stream before posting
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

      // 1. Post to #deploys as julian
      const deployRes = await fetch(`${viewerUrl}/viewer-api/posts`, {
        method: "POST",
        headers: csrfHeaders(csrfToken),
        body: JSON.stringify({ channel: "deploys", text: "www@a1b2c3 is live" }),
      });
      expect(deployRes.status).toBe(201);

      // 2. Switch --as profile to ada and post in #errors-www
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
        issue: { id: string; identifier: string };
      };

      // 3. Reply as "claude via julian" and flip status=fixed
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

      // Verify live SSE stream received thread.posted, comment.posted, and labels.changed
      await waitForSseSubstring('"type":"labels.changed"');
      expect(sseBuffer).toContain('"type":"thread.posted"');
      expect(sseBuffer).toContain('"type":"comment.posted"');

      // 4. Verify interleaved activity feed & thread detail view
      const activityRes = await fetch(`${viewerUrl}/viewer-api/activity`);
      expect(activityRes.status).toBe(200);
      const activity = (await activityRes.json()) as {
        items: Array<{ kind: string; speaker: string; channel: string; kvLabels: Record<string, string> }>;
      };
      expect(activity.items.map((i) => `${i.kind}:${i.speaker}@${i.channel}`)).toEqual([
        "post:julian@deploys",
        "post:ada@errors-www",
        "reply:claude via julian@errors-www",
      ]);

      const threadRes = await fetch(
        `${viewerUrl}/viewer-api/threads/${encodeURIComponent(errIssue.identifier)}`,
      );
      expect(threadRes.status).toBe(200);
      const thread = (await threadRes.json()) as {
        issue: { kvLabels: Record<string, string> };
        comments: Array<{ speaker: string; formattedBody: string }>;
      };
      expect(thread.issue.kvLabels).toEqual({ status: "fixed" });
      expect(thread.comments).toHaveLength(1);
      expect(thread.comments[0]?.speaker).toBe("claude via julian");

      // 5. Queue a channel task, trigger a confirmation gate, approve in viewer, and complete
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
    } finally {
      streamAbort.abort();
      await reader.cancel().catch(() => {});
    }
  });
});
