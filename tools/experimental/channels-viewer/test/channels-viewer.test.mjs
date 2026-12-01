import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseViewerCliArgs } from "../bin/paperclip-channels-viewer.mjs";
import {
  createChannelsViewerServer,
  discoverLocalViewerAuth,
  formatIssueBody,
  isLoopbackHost,
} from "../src/server.mjs";

const fullSdk = await import("../../../../packages/shared/dist/sdk/index.js");

function mutatingHeaders(csrfToken, extra = {}) {
  return {
    "Content-Type": "application/json",
    "X-Paperclip-Viewer-Request": "1",
    "X-Paperclip-Viewer-Token": csrfToken,
    ...extra,
  };
}

test("parseViewerCliArgs parses defaults and flags cleanly", () => {
  const defaults = parseViewerCliArgs([]);
  assert.equal(defaults.host, "127.0.0.1");
  assert.equal(defaults.port, 4310);
  assert.equal(defaults.allowRemote, false);
  assert.equal(defaults.profile, undefined);

  const custom = parseViewerCliArgs([
    "--port",
    "4999",
    "--host",
    "0.0.0.0",
    "--allow-remote",
    "--api-base",
    "https://acme.paperclip.app",
    "--company",
    "ACM",
    "--as",
    "julian",
  ]);
  assert.equal(custom.port, 4999);
  assert.equal(custom.host, "0.0.0.0");
  assert.equal(custom.allowRemote, true);
  assert.equal(custom.apiBase, "https://acme.paperclip.app");
  assert.equal(custom.company, "ACM");
  assert.equal(custom.profile, "julian");
});

test("loopback host guard refuses non-loopback hosts unless allowRemote is true", async () => {
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);

  await assert.rejects(
    () =>
      createChannelsViewerServer({
        sdk: fullSdk,
        host: "0.0.0.0",
        port: 0,
      }),
    /Refusing to bind.*without --allow-remote/,
  );
});

test("formatIssueBody deduplicates single-line and multi-line post descriptions", () => {
  assert.equal(
    formatIssueBody({ title: "www@a1b2c3 is live", description: null, blocks: [] }),
    "www@a1b2c3 is live",
  );
  assert.equal(
    formatIssueBody({
      title: "Ship v2",
      description: "Ship v2\n\nAll headless primitives wired.",
      blocks: [],
    }),
    "Ship v2\n\nAll headless primitives wired.",
  );
});

test("viewer server enforces CSP, Host/Origin/CSRF security, secret redaction, and full channel workflows", async (t) => {
  const tempHome = await mkdtemp(path.join(os.tmpdir(), "pc-viewer-unit-"));
  t.after(async () => {
    await rm(tempHome, { recursive: true, force: true }).catch(() => {});
  });

  await mkdir(path.join(tempHome, ".paperclip", "profiles"), { recursive: true });
  await writeFile(
    path.join(tempHome, ".paperclip", "profiles", "scanner.json"),
    JSON.stringify({ agent_api_key: "pcp_profile_secret_never_expose" }),
    "utf8",
  );

  const discovery = discoverLocalViewerAuth({
    apiBase: "http://127.0.0.1:3100",
    profile: "scanner",
    homeDir: tempHome,
    env: {},
  });
  assert.equal(discovery.authSource, "profile");
  assert.deepEqual(discovery.discoveredProfiles, [{ name: "scanner", hasKey: true }]);

  const backend = fullSdk.createInMemoryPaperclipBackend({
    companyName: "Acme Corp",
    companyPrefix: "ACM",
    agentIdentityPolicy: "open_local_profiles",
  });
  const fakeSecret = "pcp_super_secret_board_key_do_not_expose_999";
  backend.seedBoardToken({ token: fakeSecret, userId: "user-julian" });

  const viewer = await createChannelsViewerServer({
    sdk: fullSdk,
    apiBase: "http://paperclip.local",
    apiKey: fakeSecret,
    profile: "julian",
    fetchImpl: backend.fetch,
    homeDir: tempHome,
    env: {},
    port: 0,
  });
  const bound = await viewer.listen(0, "127.0.0.1");
  t.after(async () => {
    await viewer.close();
  });

  // 1. Static assets & CSP headers + path traversal protection
  const htmlRes = await fetch(`${bound.url}/`);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get("content-security-policy") || "", /default-src 'self'/);
  assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(htmlRes.headers.get("x-frame-options"), "DENY");
  const htmlBody = await htmlRes.text();
  assert.equal(htmlBody.includes(fakeSecret), false);

  const traversalRes = await fetch(`${bound.url}/..%2fpackage.json`);
  assert.equal(traversalRes.status, 404);

  // 2. Session metadata & secret non-leakage
  const sessionRes = await fetch(`${bound.url}/viewer-api/session`);
  assert.equal(sessionRes.status, 200);
  const sessionText = await sessionRes.text();
  assert.equal(sessionText.includes(fakeSecret), false);
  assert.equal(sessionText.includes("pcp_profile_secret_never_expose"), false);
  const session = JSON.parse(sessionText);
  assert.equal(session.activeProfile, "julian");
  assert.equal(session.whoami.companyPrefix, "ACM");
  assert.ok(session.csrfToken.length >= 64);

  // 3. CSRF, Origin, Sec-Fetch-Site, and immutable apiBase protections
  const noCsrfRes = await fetch(`${bound.url}/viewer-api/posts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ channel: "deploys", text: "blocked" }),
  });
  assert.equal(noCsrfRes.status, 403);

  const wrongTokenRes = await fetch(`${bound.url}/viewer-api/posts`, {
    method: "POST",
    headers: mutatingHeaders("0".repeat(64)),
    body: JSON.stringify({ channel: "deploys", text: "blocked" }),
  });
  assert.equal(wrongTokenRes.status, 403);

  const crossSiteRes = await fetch(`${bound.url}/viewer-api/session`, {
    headers: { "Sec-Fetch-Site": "cross-site" },
  });
  assert.equal(crossSiteRes.status, 403);

  const badOriginRes = await fetch(`${bound.url}/viewer-api/posts`, {
    method: "POST",
    headers: mutatingHeaders(session.csrfToken, { Origin: "http://evil.example" }),
    body: JSON.stringify({ channel: "deploys", text: "blocked" }),
  });
  assert.equal(badOriginRes.status, 403);

  const mutateApiBaseRes = await fetch(`${bound.url}/viewer-api/session`, {
    method: "POST",
    headers: mutatingHeaders(session.csrfToken),
    body: JSON.stringify({ apiBase: "https://attacker.example" }),
  });
  assert.equal(mutateApiBaseRes.status, 400);

  // 4. Post, switch profile, reply, patch kv_labels, and inspect interleaved activity feed
  const deployPostRes = await fetch(`${bound.url}/viewer-api/posts`, {
    method: "POST",
    headers: mutatingHeaders(session.csrfToken),
    body: JSON.stringify({ channel: "deploys", text: "www@a1b2c3 is live" }),
  });
  assert.equal(deployPostRes.status, 201);

  await fetch(`${bound.url}/viewer-api/session`, {
    method: "POST",
    headers: mutatingHeaders(session.csrfToken),
    body: JSON.stringify({ profile: "ada" }),
  });

  const errPostRes = await fetch(`${bound.url}/viewer-api/posts`, {
    method: "POST",
    headers: mutatingHeaders(session.csrfToken),
    body: JSON.stringify({
      channel: "errors-www",
      text: "Checkout returns 500 when the cart is empty.",
      labels: { status: "open" },
    }),
  });
  assert.equal(errPostRes.status, 201);
  const { issue: errIssue } = await errPostRes.json();

  await fetch(`${bound.url}/viewer-api/session`, {
    method: "POST",
    headers: mutatingHeaders(session.csrfToken),
    body: JSON.stringify({ profile: "claude via julian" }),
  });

  const replyRes = await fetch(
    `${bound.url}/viewer-api/threads/${encodeURIComponent(errIssue.identifier)}/replies`,
    {
      method: "POST",
      headers: mutatingHeaders(session.csrfToken),
      body: JSON.stringify({
        body: "Reproduced: `POST /api/checkout` throws in `totals()`. Fixing now.",
      }),
    },
  );
  assert.equal(replyRes.status, 201);

  const labelPatchRes = await fetch(
    `${bound.url}/viewer-api/threads/${encodeURIComponent(errIssue.identifier)}/labels`,
    {
      method: "PATCH",
      headers: mutatingHeaders(session.csrfToken),
      body: JSON.stringify({ set: { status: "fixed" } }),
    },
  );
  assert.equal(labelPatchRes.status, 200);

  const activityRes = await fetch(`${bound.url}/viewer-api/activity`);
  assert.equal(activityRes.status, 200);
  const activity = await activityRes.json();
  assert.equal(activity.items.length, 3);
  assert.deepEqual(
    activity.items.map((x) => ({ kind: x.kind, speaker: x.speaker, channel: x.channel })),
    [
      { kind: "post", speaker: "julian", channel: "deploys" },
      { kind: "post", speaker: "ada", channel: "errors-www" },
      { kind: "reply", speaker: "claude via julian", channel: "errors-www" },
    ],
  );

  // Filter activity by kv_label
  const filteredRes = await fetch(`${bound.url}/viewer-api/activity?label=status%3Dfixed`);
  const filtered = await filteredRes.json();
  assert.equal(filtered.items.some((x) => x.channel === "deploys"), false);
  assert.equal(filtered.items.some((x) => x.channel === "errors-www"), true);

  // 5. Tasks queue + human confirmation gate + completion
  const taskCreateRes = await fetch(`${bound.url}/viewer-api/tasks`, {
    method: "POST",
    headers: mutatingHeaders(session.csrfToken),
    body: JSON.stringify({
      channel: "build/auth",
      text: "Drop legacy session_v1 column",
      labels: { role: "worker" },
    }),
  });
  assert.equal(taskCreateRes.status, 201);
  const { issue: taskIssue } = await taskCreateRes.json();

  const readyRes = await fetch(`${bound.url}/viewer-api/tasks?bucket=ready`);
  const ready = await readyRes.json();
  assert.equal(ready.items.length, 1);
  assert.equal(ready.items[0].identifier, taskIssue.identifier);

  // Create a confirmation gate via SDK and resolve it through the viewer API
  const directClient = fullSdk.paperclip({
    apiBase: "http://paperclip.local",
    apiKey: fakeSecret,
    fetch: backend.fetch,
    homeDir: tempHome,
  });
  await directClient.as("worker-1").confirm(taskIssue.identifier, "Proceed with migration?", {
    continuationPolicy: "requeue_on_resolve",
  });

  const approveRes = await fetch(
    `${bound.url}/viewer-api/threads/${encodeURIComponent(taskIssue.identifier)}/approve`,
    {
      method: "POST",
      headers: mutatingHeaders(session.csrfToken),
      body: JSON.stringify({ note: "Approved after backup check" }),
    },
  );
  assert.equal(approveRes.status, 200);

  const completeRes = await fetch(
    `${bound.url}/viewer-api/tasks/${encodeURIComponent(taskIssue.identifier)}/complete`,
    {
      method: "POST",
      headers: mutatingHeaders(session.csrfToken),
      body: JSON.stringify({ message: "Migration applied cleanly" }),
    },
  );
  assert.equal(completeRes.status, 200);
  const completedPayload = await completeRes.json();
  assert.equal(completedPayload.issue.status, "done");
});
