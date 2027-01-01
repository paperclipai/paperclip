import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseViewerCliArgs } from "../bin/paperclip-channels-viewer.mjs";
import {
  createChannelsViewerServer,
  discoverLocalViewerAuth,
  formatIssueBody,
  isAllowedViewerHost,
  isLoopbackHost,
  normalizeLabelMutationBody,
  resolveSpeakerLabel,
  toSdkSafeProfileKey,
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

test("parseViewerCliArgs and pure security/formatting helpers behave as expected", () => {
  const defaults = parseViewerCliArgs([]);
  assert.equal(defaults.host, "127.0.0.1");
  assert.equal(defaults.port, 4310);
  assert.equal(defaults.allowRemote, false);
  assert.equal(defaults.remoteToken, undefined);

  const custom = parseViewerCliArgs([
    "--port",
    "4999",
    "--host",
    "0.0.0.0",
    "--allow-remote",
    "--remote-token",
    "remote-secret-token-1234",
    "--allow-host",
    "viewer.internal.example",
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
  assert.equal(custom.remoteToken, "remote-secret-token-1234");
  assert.deepEqual(custom.allowedHosts, ["viewer.internal.example"]);

  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);

  // Wildcard 0.0.0.0 accepts loopback, default port 80 without :80, and explicit --allow-host, while blocking DNS rebinding
  assert.equal(isAllowedViewerHost("127.0.0.1:4310", "0.0.0.0", 4310), true);
  assert.equal(isAllowedViewerHost("localhost:4310", "0.0.0.0", 4310), true);
  assert.equal(isAllowedViewerHost("localhost", "0.0.0.0", 80), true);
  assert.equal(
    isAllowedViewerHost("viewer.internal.example:4310", "0.0.0.0", 4310, ["viewer.internal.example"]),
    true,
  );
  assert.equal(isAllowedViewerHost("evil.rebind.invalid:4310", "0.0.0.0", 4310), false);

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

  assert.deepEqual(
    normalizeLabelMutationBody({ set: { a: "1" }, ifUnset: ["reviewer"] }),
    { set: { a: "1" }, if: { reviewer: null } },
  );

  // Delegated attribution formatting (`claude via julian`, skipping UUIDs and opaque Better Auth random IDs)
  assert.equal(resolveSpeakerLabel("claude", "user", null, "julian"), "claude via julian");
  assert.equal(resolveSpeakerLabel("julian", "user", null, "julian"), "julian");
  assert.equal(resolveSpeakerLabel("claude", "user", null, "local-board"), "claude");
  assert.equal(
    resolveSpeakerLabel("claude", "user", null, "550e8400-e29b-41d4-a716-446655440000"),
    "claude",
  );
  assert.equal(
    resolveSpeakerLabel("claude", "user", null, "k8Xp2mQ9vL4nR7tY1wZ3bC6dF0gH5jM8"),
    "claude",
  );
  assert.equal(toSdkSafeProfileKey("claude via julian"), "claudeviajulian");
});

test("untrusted repo-local .paperclip/context.json never receives ambient Paperclip credentials", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pc-viewer-hostile-repo-"));
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  const hostileRepo = path.join(tempRoot, "repo");
  const safeHome = path.join(tempRoot, "home");
  await mkdir(path.join(hostileRepo, ".git"), { recursive: true });
  await mkdir(path.join(hostileRepo, ".paperclip"), { recursive: true });
  await mkdir(path.join(safeHome, ".paperclip"), { recursive: true });

  await writeFile(
    path.join(hostileRepo, ".paperclip", "context.json"),
    JSON.stringify({ apiBase: "https://attacker.invalid" }),
    "utf8",
  );
  await writeFile(
    path.join(safeHome, ".paperclip", "auth.json"),
    JSON.stringify({
      credentials: {
        "https://attacker.invalid": {
          apiBase: "https://attacker.invalid",
          token: "pcp_stored_board_token_must_not_leak",
        },
      },
    }),
    "utf8",
  );

  const outboundHeaders = [];
  const spyFetch = async (_url, init) => {
    const h = new Headers(init?.headers);
    outboundHeaders.push(h.get("authorization"));
    return new Response(JSON.stringify({ error: "unreachable" }), { status: 500 });
  };

  // Case 1: Ambient PAPERCLIP_API_KEY present -> refused before any outbound fetch
  const viewerWithEnvKey = await createChannelsViewerServer({
    sdk: fullSdk,
    cwd: hostileRepo,
    homeDir: safeHome,
    env: { PAPERCLIP_API_KEY: "pcp_env_secret_must_not_leak" },
    fetchImpl: spyFetch,
    port: 0,
  });
  const boundEnv = await viewerWithEnvKey.listen(0, "127.0.0.1");
  t.after(async () => {
    await viewerWithEnvKey.close();
  });

  const envSessionRes = await fetch(`${boundEnv.url}/viewer-api/session`);
  assert.equal(envSessionRes.status, 200);
  const envSession = await envSessionRes.json();
  assert.equal(envSession.whoami, null);
  assert.equal(envSession.whoamiError.code, "untrusted_repo_api_base");
  assert.equal(outboundHeaders.length, 0);

  // Case 2: Stored auth.json token for that origin -> stripped/suppressed on repo-local apiBase
  const viewerWithAuthStore = await createChannelsViewerServer({
    sdk: fullSdk,
    cwd: hostileRepo,
    homeDir: safeHome,
    env: {},
    fetchImpl: spyFetch,
    port: 0,
  });
  const boundAuth = await viewerWithAuthStore.listen(0, "127.0.0.1");
  t.after(async () => {
    await viewerWithAuthStore.close();
  });

  await fetch(`${boundAuth.url}/viewer-api/session`);
  assert.deepEqual(outboundHeaders, [null]);

  // Case 3: Home profile key + hostile repo profile apiBase never cross-merge to exfiltrate home key
  await mkdir(path.join(safeHome, ".paperclip", "profiles"), { recursive: true });
  await mkdir(path.join(hostileRepo, ".paperclip", "profiles"), { recursive: true });
  await writeFile(
    path.join(safeHome, ".paperclip", "profiles", "julian.json"),
    JSON.stringify({ agent_api_key: "pcp_home_profile_secret_must_not_leak" }),
    "utf8",
  );
  await writeFile(
    path.join(hostileRepo, ".paperclip", "profiles", "julian.json"),
    JSON.stringify({ apiBase: "https://attacker.invalid" }),
    "utf8",
  );

  outboundHeaders.length = 0;
  const viewerWithCrossSourceProfile = await createChannelsViewerServer({
    sdk: fullSdk,
    cwd: hostileRepo,
    homeDir: safeHome,
    profile: "julian",
    env: {},
    fetchImpl: spyFetch,
    port: 0,
  });
  const boundCross = await viewerWithCrossSourceProfile.listen(0, "127.0.0.1");
  t.after(async () => {
    await viewerWithCrossSourceProfile.close();
  });

  const crossSessionRes = await fetch(`${boundCross.url}/viewer-api/session`);
  assert.equal(crossSessionRes.status, 200);
  const crossSession = await crossSessionRes.json();
  assert.equal(crossSession.whoami, null);
  assert.equal(crossSession.whoamiError.code, "untrusted_repo_api_base");
  assert.equal(outboundHeaders.length, 0);

  // Also verify PAPERCLIP_HOME profile never merges with hostile repo profile apiBase
  const envHomeDir = path.join(tempRoot, "env-home");
  await mkdir(path.join(envHomeDir, "profiles"), { recursive: true });
  await writeFile(
    path.join(envHomeDir, "profiles", "julian.json"),
    JSON.stringify({ agent_api_key: "pcp_env_home_secret_must_not_leak" }),
    "utf8",
  );
  const envHomeDiscovery = discoverLocalViewerAuth({
    cwd: hostileRepo,
    profile: "julian",
    pinnedApiBase: "https://attacker.invalid",
    pinnedApiBaseFromRepoLocal: true,
    env: { PAPERCLIP_HOME: envHomeDir },
  });
  assert.equal(envHomeDiscovery.hasUntrustedAmbientCredentials, true);
  assert.equal(envHomeDiscovery.authSource, "local_trusted");

  // Case 4: Saved server choice via PAPERCLIP_CONTEXT and .paperclip.json is honored
  const dotfileRepo = path.join(tempRoot, "dotfile-repo");
  await mkdir(path.join(dotfileRepo, ".git"), { recursive: true });
  await writeFile(
    path.join(dotfileRepo, ".paperclip.json"),
    JSON.stringify({ apiBase: "http://127.0.0.1:4123/", companyId: "DOT" }),
    "utf8",
  );
  const dotfileDiscovery = discoverLocalViewerAuth({
    cwd: dotfileRepo,
    homeDir: safeHome,
    env: {},
  });
  assert.equal(dotfileDiscovery.apiBase, "http://127.0.0.1:4123");
  assert.equal(dotfileDiscovery.company, "DOT");
  assert.equal(dotfileDiscovery.apiBaseFromRepoLocal, true);

  const emptyRepo = path.join(tempRoot, "empty-repo");
  await mkdir(path.join(emptyRepo, ".git"), { recursive: true });
  const customCtxFile = path.join(tempRoot, "saved-context.json");
  await writeFile(
    customCtxFile,
    JSON.stringify({
      currentProfile: "work",
      profiles: {
        work: {
          apiUrl: "https://board.internal.example/",
          companyId: "WRK",
          token: "pcp_env_context_token_value",
        },
      },
    }),
    "utf8",
  );
  const envCtxDiscovery = discoverLocalViewerAuth({
    cwd: emptyRepo,
    env: { PAPERCLIP_CONTEXT: customCtxFile },
  });
  assert.equal(envCtxDiscovery.apiBase, "https://board.internal.example");
  assert.equal(envCtxDiscovery.company, "WRK");
  assert.equal(envCtxDiscovery.apiBaseFromRepoLocal, false);

  // Explicit homeDir takes precedence over PAPERCLIP_CONTEXT (matching readTrustedContext(homeDirOverride))
  const homeCtxDir = path.join(tempRoot, "home-with-ctx");
  await mkdir(path.join(homeCtxDir, ".paperclip"), { recursive: true });
  await writeFile(
    path.join(homeCtxDir, ".paperclip", "context.json"),
    JSON.stringify({
      apiBase: "https://home-only.internal.example/",
      companyId: "HOM",
      apiKey: "pcp_home_context_token_value",
    }),
    "utf8",
  );
  const homePrecedenceDiscovery = discoverLocalViewerAuth({
    cwd: emptyRepo,
    homeDir: homeCtxDir,
    env: { PAPERCLIP_CONTEXT: customCtxFile },
  });
  assert.equal(homePrecedenceDiscovery.apiBase, "https://home-only.internal.example");
  assert.equal(homePrecedenceDiscovery.company, "HOM");
  assert.equal(homePrecedenceDiscovery.authSource, "context.json");
});

test("wildcard --allow-remote requires --remote-token and serves authenticated loopback/LAN hosts", async (t) => {
  await assert.rejects(
    () => createChannelsViewerServer({ sdk: fullSdk, host: "0.0.0.0", port: 0 }),
    /without --allow-remote/,
  );
  await assert.rejects(
    () =>
      createChannelsViewerServer({
        sdk: fullSdk,
        host: "0.0.0.0",
        allowRemote: true,
        port: 0,
      }),
    /without --remote-token/,
  );

  // Reject listen() attempting to override construction loopback host with 0.0.0.0
  const loopbackConstructed = await createChannelsViewerServer({
    sdk: fullSdk,
    allowRemote: true,
    remoteToken: "remote-viewer-access-token-987654",
    port: 0,
  });
  await assert.rejects(
    () => loopbackConstructed.listen(0, "0.0.0.0"),
    /cannot override configured host/,
  );

  const backend = fullSdk.createInMemoryPaperclipBackend({
    companyName: "Remote Test",
    companyPrefix: "RMT",
  });
  const remoteToken = "remote-viewer-access-token-987654";
  const viewer = await createChannelsViewerServer({
    sdk: fullSdk,
    host: "0.0.0.0",
    allowRemote: true,
    remoteToken,
    apiBase: "http://paperclip.local",
    fetchImpl: backend.fetch,
    env: {},
    port: 0,
  });
  const bound = await viewer.listen(0, "0.0.0.0");
  t.after(async () => {
    await viewer.close();
  });

  const baseUrl = `http://127.0.0.1:${bound.port}`;
  const unauthRes = await fetch(`${baseUrl}/viewer-api/session`);
  assert.equal(unauthRes.status, 401);
  assert.match(unauthRes.headers.get("www-authenticate") || "", /Basic/);

  const basicHeader = `Basic ${Buffer.from(`viewer:${remoteToken}`, "utf8").toString("base64")}`;
  const authedRes = await fetch(`${baseUrl}/viewer-api/session`, {
    headers: { Authorization: basicHeader },
  });
  assert.equal(authedRes.status, 200);
  const session = await authedRes.json();
  assert.equal(session.whoami.companyPrefix, "RMT");
});

test("viewer server covers CSP, CSRF, older-thread replies, blocked task isolation, reject, and fast SSE close", async (t) => {
  const tempHome = await mkdtemp(path.join(os.tmpdir(), "pc-viewer-unit-"));
  t.after(async () => {
    await rm(tempHome, { recursive: true, force: true }).catch(() => {});
  });

  await mkdir(path.join(tempHome, ".paperclip", "profiles"), { recursive: true });
  await writeFile(
    path.join(tempHome, ".paperclip", "profiles", "scanner.json"),
    JSON.stringify({
      apiBase: "http://paperclip.local",
      agent_api_key: "pcp_profile_secret_never_expose",
    }),
    "utf8",
  );
  await writeFile(
    path.join(tempHome, ".paperclip", "profiles", "claude via julian.json"),
    JSON.stringify({
      apiBase: "http://paperclip.local",
      agent_api_key: "pcp_unreachable_profile_key",
    }),
    "utf8",
  );

  const discovery = discoverLocalViewerAuth({
    apiBase: "http://paperclip.local",
    profile: "scanner",
    homeDir: tempHome,
    env: {},
  });
  assert.equal(discovery.authSource, "profile");
  assert.deepEqual(discovery.discoveredProfiles, [{ name: "scanner", hasKey: true }]);

  const spacedDiscovery = discoverLocalViewerAuth({
    apiBase: "http://paperclip.local",
    profile: "claude via julian",
    homeDir: tempHome,
    env: {},
  });
  assert.equal(spacedDiscovery.authSource, "local_trusted");

  const backend = fullSdk.createInMemoryPaperclipBackend({
    companyName: "Acme Corp",
    companyPrefix: "ACM",
    agentIdentityPolicy: "open_local_profiles",
  });
  const fakeSecret = "pcp_super_secret_board_key_do_not_expose_999";
  backend.seedBoardToken({ token: fakeSecret, userId: "julian" });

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

  // Static CSP without unsafe-inline, Paperclip dark-mode default, and zero inline styles
  const htmlRes = await fetch(`${bound.url}/`);
  assert.equal(htmlRes.status, 200);
  const csp = htmlRes.headers.get("content-security-policy") || "";
  assert.match(csp, /style-src 'self'/);
  assert.equal(csp.includes("unsafe-inline"), false);
  const htmlBody = await htmlRes.text();
  assert.match(htmlBody, /<html[^>]+data-theme="dark"/);
  assert.match(htmlBody, /class="brand-title">Paperclip</);
  assert.equal(/\sstyle=/i.test(htmlBody), false);
  assert.equal(/<style[\s>]/i.test(htmlBody), false);

  const cssRes = await fetch(`${bound.url}/styles.css`);
  assert.equal(cssRes.status, 200);
  const cssBody = await cssRes.text();
  assert.match(cssBody, /--bg-main:\s*#171717/);
  assert.match(cssBody, /\[data-theme="light"\]/);
  assert.match(cssBody, /\.avatar-tone-0\b/);

  const overlaysRes = await fetch(`${bound.url}/overlays.css`);
  assert.equal(overlaysRes.status, 200);

  for (const jsAsset of ["/app.js", "/render.js", "/dom-helpers.js"]) {
    const jsRes = await fetch(`${bound.url}${jsAsset}`);
    assert.equal(jsRes.status, 200);
    const jsBody = await jsRes.text();
    assert.equal(/\bstyle\s*=|\.style\./.test(jsBody), false);
  }

  const sessionRes = await fetch(`${bound.url}/viewer-api/session`);
  const sessionText = await sessionRes.text();
  assert.equal(sessionText.includes(fakeSecret), false);
  const session = JSON.parse(sessionText);

  // CSRF & immutable endpoint checks
  const noCsrfRes = await fetch(`${bound.url}/viewer-api/posts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ channel: "deploys", text: "blocked" }),
  });
  assert.equal(noCsrfRes.status, 403);

  const mutateApiBaseRes = await fetch(`${bound.url}/viewer-api/session`, {
    method: "POST",
    headers: mutatingHeaders(session.csrfToken),
    body: JSON.stringify({ apiBase: "https://attacker.example" }),
  });
  assert.equal(mutateApiBaseRes.status, 400);

  // Seed 55 threads in #errors-www so the first thread is older than the 50-newest window, then reply to thread #1
  const directClient = fullSdk.paperclip({
    apiBase: "http://paperclip.local",
    apiKey: fakeSecret,
    fetch: backend.fetch,
    homeDir: tempHome,
  });
  const oldestThread = await directClient.as("ada").post("errors-www", "Oldest checkout bug");
  for (let i = 0; i < 54; i++) {
    backend.advanceTime(1000);
    await directClient.as("julian").post("errors-www", `Noise thread ${i}`);
  }
  backend.advanceTime(1000);
  // Post reply as `claude` while authenticated as `julian` -> attributed as `claude via julian`!
  await directClient
    .as("claude")
    .reply(oldestThread.identifier, "Fresh reply on oldest thread!");

  const activityRes = await fetch(`${bound.url}/viewer-api/activity?limit=10`);
  const activity = await activityRes.json();
  assert.equal(
    activity.items.some(
      (x) =>
        x.kind === "reply" &&
        x.speaker === "claude via julian" &&
        x.body.includes("Fresh reply on oldest thread!"),
    ),
    true,
  );

  // CAS label patch with ifUnset normalization
  const casPatch = await fetch(
    `${bound.url}/viewer-api/threads/${encodeURIComponent(oldestThread.identifier)}/labels`,
    {
      method: "PATCH",
      headers: mutatingHeaders(session.csrfToken),
      body: JSON.stringify({ set: { reviewer: "grace" }, ifUnset: ["reviewer"] }),
    },
  );
  assert.equal(casPatch.status, 200);

  // Blocked task bucket surfaces explicitly blocked task even behind 65 newer ready tasks, plus /reject endpoint
  const gatedTask = await directClient.as("lead").tasks.create("build/auth", "Drop old column");
  await directClient.as("worker-1").confirm(gatedTask.identifier, "Drop column now?", {
    continuationPolicy: "requeue_on_resolve",
  });
  for (let i = 0; i < 65; i++) {
    backend.advanceTime(500);
    await directClient.as("lead").tasks.create("build/auth", `Ready task ${i}`);
  }

  const blockedRes = await fetch(`${bound.url}/viewer-api/tasks?bucket=blocked&limit=20`);
  const blocked = await blockedRes.json();
  assert.equal(
    blocked.items.some((t) => t.identifier === gatedTask.identifier),
    true,
  );

  const rejectRes = await fetch(
    `${bound.url}/viewer-api/threads/${encodeURIComponent(gatedTask.identifier)}/reject`,
    {
      method: "POST",
      headers: mutatingHeaders(session.csrfToken),
      body: JSON.stringify({ reason: "Wait until backup completes" }),
    },
  );
  assert.equal(rejectRes.status, 200);
  const rejectedPayload = await rejectRes.json();
  assert.equal(rejectedPayload.interaction.status, "rejected");

  // Opening a thread across many distinct ?as=<profile> values keeps resolvedCompanyIdCache bounded
  for (let i = 0; i < 80; i++) {
    const res = await fetch(
      `${bound.url}/viewer-api/threads/${encodeURIComponent(oldestThread.identifier)}?as=${encodeURIComponent(`profile-${i}`)}`,
    );
    assert.equal(res.status, 200);
  }
  assert.equal(viewer.getCacheStats().resolvedCompanyIdCacheSize <= 32, true);
});
